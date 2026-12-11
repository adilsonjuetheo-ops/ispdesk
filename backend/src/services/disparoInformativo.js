import { db } from '../db/index.js';
import { clientes, conversas, mensagens } from '../db/schema.js';
import { eq, and, ne, inArray, sql } from 'drizzle-orm';
import { criarSgp } from '../services/sgp.js';
import { enviarTemplate, motivoParaNaoDisparar } from '../services/whatsapp.js';
import {
  variantesTelefoneBR, telefoneImplausivel, chaveTelefone, chavesParticulares,
} from '../services/telefone.js';

// Aviso informativo de uma via, para toda a base — hoje só a mudança de
// número da Express.
//
// É diferente de tudo que já existia aqui: lembrete e aviso de suspensão
// falam com quem tem uma pendência, e esta fala com TODO MUNDO. Isso muda o
// que pode dar errado, e daí as três regras abaixo.
//
// 1. Só quem tem CONTRATO ATIVO. Cliente "ativo" no SGP sem contrato ativo é
//    ex-cliente; mandar "olá, cliente da Express" para quem cancelou é
//    mensagem não solicitada a quem não tem relação com o provedor, que é a
//    definição de spam para a Meta.
// 2. Um telefone, uma mensagem. Marido e esposa com dois cadastros e o mesmo
//    número recebem o mesmo aviso duas vezes — para quem lê é mensagem
//    repetida, e repetição é o que faz o dedo ir no "denunciar".
// 3. Lote diário com teto. Número novo começa limitado pela Meta, e disparar
//    a base inteira de uma vez num número sem reputação é como a Express
//    perdeu a conta anterior.
const LOTE_PADRAO = 80;

// Quem recebe o aviso. Só leitura: não manda nada, não grava nada.
export async function publicoDoAviso(tenant) {
  const sgp = criarSgp(tenant);
  if (!sgp || typeof sgp.baseParaAviso !== 'function') {
    return { erro: 'Este SGP não sabe listar a base de clientes.' };
  }

  const { contratos, clientesAtivos } = await sgp.baseParaAviso();

  const ignorados = new Set(chavesParticulares(tenant.numerosIgnorados));
  const descartados = {};
  const porChave = new Map();
  const comContrato = new Set(contratos.map(c => String(c.idCliente)));

  for (const c of clientesAtivos) {
    const conta = motivo => { descartados[motivo] = (descartados[motivo] || 0) + 1; };

    if (!comContrato.has(String(c.id))) { conta('sem contrato ativo (ex-cliente)'); continue; }
    if (!c.telefone) { conta('sem telefone no cadastro'); continue; }

    const ruim = telefoneImplausivel(c.telefone);
    if (ruim) { conta(`telefone inválido (${ruim.replace(/^\S+ — /, '')})`); continue; }

    const chave = chaveTelefone(c.telefone);
    if (ignorados.has(chave)) { conta('número do próprio provedor'); continue; }

    const ja = porChave.get(chave);
    if (ja) { ja.nomes.push(c.nome); conta('mesmo telefone de outro cadastro'); continue; }
    porChave.set(chave, { telefone: c.telefone, nomes: [c.nome] });
  }

  return {
    clientesAtivos: clientesAtivos.length,
    contratosAtivos: contratos.length,
    destinatarios: [...porChave.values()],
    descartados,
  };
}

// Marca a conversa deste telefone como "o bot não fala aqui".
//
// A conversa é criada agora, pelo próprio disparo, justamente para carregar
// essa marca: quando o cliente responder, o webhook encontra a conversa
// pronta e silenciada. Sem isso a resposta abriria conversa nova, sem marca
// nenhuma, e o bot atenderia.
async function registrarEnvio(tenant, telefone, texto) {
  let [cliente] = await db.select().from(clientes)
    .where(and(eq(clientes.tenantId, tenant.id), inArray(clientes.whatsapp, variantesTelefoneBR(telefone))))
    .orderBy(sql`${clientes.ultimoContato} desc nulls last`)
    .limit(1);

  if (!cliente) {
    [cliente] = await db.insert(clientes)
      .values({ tenantId: tenant.id, whatsapp: telefone, nome: telefone }).returning();
  }

  let [conversa] = await db.select().from(conversas)
    .where(and(
      eq(conversas.tenantId, tenant.id),
      eq(conversas.clienteId, cliente.id),
      ne(conversas.status, 'encerrada'),
    )).limit(1);

  if (!conversa) {
    [conversa] = await db.insert(conversas)
      .values({ tenantId: tenant.id, clienteId: cliente.id, status: 'bot', botSilenciado: true })
      .returning();
  } else {
    // Conversa já aberta (o cliente falou com a Express hoje): silencia a que
    // existe. Não dá para abrir outra — o painel mostraria duas do mesmo
    // cliente, e a resposta dele cairia em qualquer uma das duas.
    await db.update(conversas).set({ botSilenciado: true }).where(eq(conversas.id, conversa.id));
  }

  await db.insert(mensagens).values({ conversaId: conversa.id, origem: 'bot', conteudo: texto });
  await db.update(conversas).set({
    ultimaMensagem: texto.slice(0, 200), ultimaMsgEm: new Date(), ultimaMsgOrigem: 'bot',
  }).where(eq(conversas.id, conversa.id));
}

export async function dispararAviso(tenant, { template, limite = LOTE_PADRAO, simular = true } = {}) {
  if (!template) return { erro: 'Informe o nome do template aprovado.' };

  const publico = await publicoDoAviso(tenant);
  if (publico.erro) return publico;

  // Quem já recebeu não recebe de novo, nunca. Este aviso é de uma via: a
  // segunda cópia não informa nada e só irrita.
  const jaAvisados = new Set((await db.execute(sql`
    SELECT cl.whatsapp FROM ${mensagens} m
      JOIN ${conversas} c ON c.id = m.conversa_id
      JOIN ${clientes} cl ON cl.id = c.cliente_id
     WHERE c.tenant_id = ${tenant.id}
       AND m.conteudo LIKE ${'[Sistema] Aviso informativo (' + template + ')%'}
  `)).rows.map(r => chaveTelefone(r.whatsapp)).filter(Boolean));

  const pendentes = publico.destinatarios.filter(d => !jaAvisados.has(chaveTelefone(d.telefone)));
  const lote = pendentes.slice(0, Math.max(1, Number(limite) || LOTE_PADRAO));

  const resultado = {
    simulacao: simular,
    clientesAtivos: publico.clientesAtivos,
    publico: publico.destinatarios.length,
    jaAvisados: publico.destinatarios.length - pendentes.length,
    pendentes: pendentes.length,
    loteDeHoje: lote.length,
    enviados: 0,
    descartados: publico.descartados,
    falhas: [],
    previa: simular ? lote.slice(0, 20).map(d => ({ telefone: d.telefone, nome: d.nomes[0] })) : undefined,
  };

  if (simular) return resultado;

  const impedimento = await motivoParaNaoDisparar(tenant);
  if (impedimento) return { ...resultado, erro: `Disparo cancelado: ${impedimento}.` };

  const texto = `[Sistema] Aviso informativo (${template}) enviado.`;
  for (const destino of lote) {
    try {
      await enviarTemplate(tenant, destino.telefone, template, tenant.lembreteFaturaIdioma || 'pt_BR', []);
      await registrarEnvio(tenant, destino.telefone, texto);
      resultado.enviados++;
    } catch (err) {
      resultado.falhas.push(`${destino.nomes[0] || destino.telefone}: ${err.message}`);
    }
  }
  return resultado;
}
