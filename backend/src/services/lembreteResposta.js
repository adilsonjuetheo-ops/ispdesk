import { db } from '../db/index.js';
import { conversas, clientes, mensagens } from '../db/schema.js';
import { sql } from 'drizzle-orm';
import { variantesTelefoneBR } from './telefone.js';

// Quanto tempo depois do lembrete uma mensagem ainda conta como resposta a ele.
const JANELA_DIAS = 5;

// Acha o último lembrete de fatura mandado para este telefone.
//
// Procurar só dentro da conversa atual era o que havia antes, e falhava nos
// dois casos mais comuns:
//
// 1. O lembrete sai de manhã, a conversa fecha por inatividade às 4 horas, e o
//    cliente responde à tarde — a resposta abre conversa NOVA e o lembrete fica
//    na anterior, invisível.
// 2. O SGP devolve o telefone com o nono dígito e o WhatsApp entrega a resposta
//    sem ele (ou o contrário). São dois cadastros de cliente para a mesma
//    pessoa: o lembrete fica gravado em um e a resposta cai no outro. Em 30
//    dias isso aconteceu com 803 lembretes — 157 só na Express.
//
// Daí a busca ser por telefone (todas as grafias) e por tempo, não por conversa.
export async function lembreteRecenteDoCliente(tenantId, telefone, wamidAtual) {
  const variantes = variantesTelefoneBR(telefone);
  if (!variantes.length) return null;
  // Lista literal em vez de `= ANY(array)`: o driver manda o array JS como
  // texto e o Postgres recusa ("requires array on right side").
  const grafias = sql.join(variantes.map(v => sql`${v}`), sql`, `);

  const { rows } = await db.execute(sql`
    SELECT m.conteudo, m.enviada_em
      FROM ${mensagens} m
      JOIN ${conversas} c ON c.id = m.conversa_id
      JOIN ${clientes} cl ON cl.id = c.cliente_id
     WHERE c.tenant_id = ${tenantId}
       AND cl.whatsapp IN (${grafias})
       AND m.conteudo LIKE '[Sistema] Lembrete de fatura%'
       AND m.enviada_em > now()::timestamp - make_interval(days => ${JANELA_DIAS})
     ORDER BY m.enviada_em DESC
     LIMIT 1
  `);
  const lembrete = rows[0];
  if (!lembrete) return null;

  // Primeira resposta, e só ela: se o cliente já escreveu depois do lembrete, a
  // conversa está andando e quem decide o que dizer é a IA, com o histórico.
  // A mensagem de agora já está gravada, então ela mesma é descontada pelo
  // wamid — sem isso nenhuma resposta seria "a primeira".
  const { rows: depois } = await db.execute(sql`
    SELECT count(*)::int AS total
      FROM ${mensagens} m
      JOIN ${conversas} c ON c.id = m.conversa_id
      JOIN ${clientes} cl ON cl.id = c.cliente_id
     WHERE c.tenant_id = ${tenantId}
       AND cl.whatsapp IN (${grafias})
       AND m.origem = 'cliente'
       AND m.enviada_em > ${lembrete.enviada_em}
       AND (${wamidAtual}::text IS NULL OR m.wamid IS DISTINCT FROM ${wamidAtual})
  `);
  if (Number(depois[0]?.total || 0) > 0) return null;

  // "[Sistema] Lembrete de fatura (pós-vencimento) enviado — Mensalidade,
  // vencimento 25/11/2026" → "pós-vencimento" e o resto, para a IA situar-se.
  const texto = String(lembrete.conteudo || '');
  // "(internet suspensa)" é um caso à parte: além de vencida, a internet do
  // cliente está cortada e ele recebeu dois botões de ação. A IA precisa saber
  // disso para não responder como se fosse só um lembrete de pagamento.
  const tipo = /internet suspensa/i.test(texto)
    ? 'suspensa'
    : /pós-vencimento|pos-vencimento/i.test(texto) ? 'vencida' : 'a vencer';
  const detalhe = texto.split('—').slice(1).join('—').trim() || null;

  return { enviadaEm: lembrete.enviada_em, tipo, detalhe };
}

// Texto que o provedor responde a quem avisa que vai pagar. {nome} vira o
// primeiro nome do cliente — a Express pediu "Certinho, Viviane!", e um "nome"
// que é só o número de telefone (cadastro criado pelo próprio WhatsApp) não
// pode virar saudação.
export const RESPOSTA_LEMBRETE_PADRAO =
  'Combinado, obrigado pelo retorno! 😊 Se precisar de algo, estamos à disposição.';

// Primeiro nome, capitalizado, para usar como vocativo. Devolve '' quando o
// "nome" é só o número de telefone (cadastro que o próprio WhatsApp criou) ou
// está vazio — chamar alguém de "5533988…" é pior do que não chamar de nada.
//
// Também serve aos templates: o SGP devolve o nome inteiro em CAIXA ALTA
// ("EDSON RIBEIRO DE OLIVEIRA"), e "Olá, EDSON RIBEIRO DE OLIVEIRA" parece
// grito de cobrança.
export function primeiroNome(bruto) {
  const limpo = String(bruto || '').trim();
  if (!limpo || /^\+?\d[\d\s()-]*$/.test(limpo)) return '';
  const primeiro = limpo.split(/\s+/)[0];
  return primeiro.charAt(0).toUpperCase() + primeiro.slice(1).toLowerCase();
}

export function montarRespostaLembrete(tenant, cliente) {
  const modelo = (tenant?.respostaLembrete || '').trim() || RESPOSTA_LEMBRETE_PADRAO;
  if (!modelo.includes('{nome}')) return modelo;

  const nome = primeiroNome(cliente?.nome);

  // Sem nome, tira o vocativo inteiro em vez de deixar "Certinho, !".
  return nome
    ? modelo.replace(/\{nome\}/g, nome)
    : modelo.replace(/,?\s*\{nome\}/g, '').replace(/\s+([!?.,])/g, '$1');
}

// O provedor mandou a este cliente algo de pagamento nos últimos dias?
//
// Serve para o comprovante: a regra do bot presume "pagamento por fora" quando
// o recebedor é pessoa física, e a exceção era "a menos que o provedor tenha
// mandado o código NESTA CONVERSA". Só que a 2ª via sai num dia, a conversa
// fecha por inatividade em 4 horas e o comprovante chega no dia seguinte, em
// conversa nova — a exceção nunca valia. Caso real: Express, 04/12 o bot
// mandou o PIX, 05/12 a cliente mandou o comprovante e foi transferida.
//
// Por telefone e por tempo, pelo mesmo motivo de `lembreteRecenteDoCliente`:
// o cadastro do cliente pode estar duplicado pelo nono dígito.
export async function cobrancaEnviadaRecente(tenantId, telefone, dias = 7) {
  const variantes = variantesTelefoneBR(telefone);
  if (!variantes.length) return null;
  const grafias = sql.join(variantes.map(v => sql`${v}`), sql`, `);

  const { rows } = await db.execute(sql`
    SELECT m.conteudo, m.enviada_em
      FROM ${mensagens} m
      JOIN ${conversas} c ON c.id = m.conversa_id
      JOIN ${clientes} cl ON cl.id = c.cliente_id
     WHERE c.tenant_id = ${tenantId}
       AND cl.whatsapp IN (${grafias})
       AND m.origem <> 'cliente'
       AND m.enviada_em > now()::timestamp - make_interval(days => ${dias})
       AND (m.conteudo LIKE '[Sistema] Lembrete de fatura%'
            OR m.conteudo LIKE '00020126%'
            OR m.conteudo LIKE '[Arquivo] boleto%')
     ORDER BY m.enviada_em DESC
     LIMIT 1
  `);
  const achado = rows[0];
  if (!achado) return null;

  const texto = String(achado.conteudo || '');
  const tipo = texto.startsWith('[Sistema] Lembrete')
    ? 'lembrete de fatura'
    : texto.startsWith('[Arquivo] boleto') ? 'boleto em PDF' : 'código PIX da fatura';

  const dia = new Date(achado.enviada_em)
    .toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

  return { tipo, dia };
}
