import { db } from '../db/index.js';
import { tenants, lembreteFaturaEnviados } from '../db/schema.js';
import { eq, and, inArray } from 'drizzle-orm';
import { criarSgp } from '../services/sgp.js';
import { enviarTemplate, motivoParaNaoDisparar } from '../services/whatsapp.js';
import { primeiroNome } from '../services/lembreteResposta.js';
import { telefoneImplausivel } from '../services/telefone.js';
import { registrarMensagemBot } from './lembreteFaturas.js';

// Aviso de internet suspensa.
//
// Vai para quem está com o acesso cortado por inadimplência, com dois botões
// de resposta rápida ("Quero liberar agora" / "Enviar minha fatura"). Quem
// toca cai no bot, que já sabe fazer desbloqueio em confiança e 2ª via.
//
// É mensagem PAGA e vai para cliente contrariado, então todo o cuidado deste
// arquivo está em não mandar para quem não devia. As quatro travas:
//
// 1. `avisoSuspensaoStatus` vazio não envia nada. O código de status que
//    significa "cortado por falta de pagamento" muda de instalação para
//    instalação do SGP, e chutar é mandar cobrança para cliente em dia.
// 2. Fatura vencida mais antiga acima de `avisoSuspensaoMaxDias` fica de fora:
//    quem está cortado há meses não religa por WhatsApp, e o caso é negociação
//    com atendente.
// 3. Contrato com MAIS DE UMA fatura vencida fica de fora — explicado em
//    UMA_VENCIDA, logo abaixo.
// 4. Uma vez por fatura, para sempre (`lembrete_fatura_enviados`). Cliente que
//    segue cortado no mesmo título não recebe de novo; no mês seguinte, com
//    título novo, recebe.

const MAX_DIAS_PADRAO = 30;

// Por que só contrato com UMA fatura vencida:
//
// O template aprovado fala no singular — "uma fatura em aberto de R$ {{2}},
// com vencimento em {{3}}" — e promete que "a liberação acontece
// automaticamente após a confirmação". Para quem tem duas vencidas as duas
// frases ficam erradas de uma vez: o valor mostrado é menor do que a dívida, e
// pagar só aquela fatura não religa nada, porque a outra continua vencida.
//
// Cliente que paga e não é religado liga reclamando, com razão. Ele continua
// recebendo o lembrete normal de pós-vencimento, que não promete religar.
const UMA_VENCIDA = 1;

function formatarData(dataStr) {
  return new Date(`${dataStr}T00:00:00`).toLocaleDateString('pt-BR');
}

function diasDesde(dataISO) {
  const hoje = new Date(new Date().toISOString().slice(0, 10));
  return Math.round((hoje - new Date(dataISO)) / 86400000);
}

// Separa os candidatos do SGP entre quem recebe e quem não recebe, dizendo o
// motivo de cada descarte. O motivo aparece no painel: sem ele, "0 enviados"
// não diz se o filtro está apertado demais ou se ninguém está cortado.
function peneirar(candidatos, { maxDias }) {
  const aptos = [];
  const descartados = [];

  for (const c of candidatos) {
    const fatura = c.vencidas?.[0];
    const nome = c.clienteNome || `cliente ${c.idCliente}`;

    if (!fatura) {
      // Cortado sem fatura vencida: pode ser bloqueio manual que usa o mesmo
      // código, contrato em cancelamento, ou pagamento ainda não baixado.
      // Em qualquer um dos casos, cobrar é errado.
      descartados.push({ nome, motivo: 'cortado, mas sem fatura vencida' });
      continue;
    }
    if (c.vencidas.length > UMA_VENCIDA) {
      descartados.push({ nome, motivo: `${c.vencidas.length} faturas vencidas — vai pelo lembrete comum` });
      continue;
    }
    if (!c.telefone) {
      descartados.push({ nome, motivo: 'sem telefone no cadastro do SGP' });
      continue;
    }
    // Telefone inventado no cadastro manda a cobrança para um estranho. Na
    // primeira rodada deste aviso, 6 dos 23 envios foram para o mesmo
    // 11111111111 — seis clientes diferentes, um único desconhecido.
    const implausivel = telefoneImplausivel(c.telefone);
    if (implausivel) {
      descartados.push({ nome, motivo: `telefone inválido no cadastro (${implausivel})` });
      continue;
    }
    const atraso = diasDesde(fatura.dataVencimento);
    if (atraso > maxDias) {
      descartados.push({ nome, motivo: `${atraso} dias de atraso (teto: ${maxDias})` });
      continue;
    }

    aptos.push({ ...c, fatura, atraso });
  }

  return { aptos, descartados };
}

async function enviarAviso(tenant, candidato, { simular }) {
  const { fatura, telefone } = candidato;
  const valor = Number(fatura.valor || 0).toFixed(2).replace('.', ',');
  const vencimento = formatarData(fatura.dataVencimento);

  // {{2}} vai sem "R$": o corpo aprovado já escreve "de R$ {{2}}", e mandar o
  // cifrão aqui faria o cliente ler "de R$ R$ 84,90".
  const parametros = [
    primeiroNome(candidato.clienteNome) || 'tudo bem',
    valor,
    vencimento,
  ];

  if (simular) {
    return {
      enviado: false,
      simulado: true,
      cliente: candidato.clienteNome,
      telefone,
      valor,
      vencimento,
      atraso: candidato.atraso,
      contrato: candidato.idContrato,
    };
  }

  await enviarTemplate(
    tenant, telefone,
    tenant.avisoSuspensaoTemplate,
    tenant.lembreteFaturaIdioma || 'pt_BR',
    parametros,
  );

  // O rótulo "Lembrete de fatura (internet suspensa)" não é enfeite: é o que
  // faz `lembreteRecenteDoCliente` e `cobrancaEnviadaRecente` reconhecerem
  // este envio. Sem ele, o cliente que responde "pago amanhã" seria tratado
  // como alguém chegando do nada, e o comprovante dele viraria transferência.
  const resumo = `[Sistema] Lembrete de fatura (internet suspensa) enviado — internet cortada, vencimento ${vencimento}, R$ ${valor}.`;
  await registrarMensagemBot(tenant, telefone, resumo);

  console.log(`[suspensao] ${tenant.nome}: aviso enviado a ${candidato.clienteNome} (contrato ${candidato.idContrato}, ${candidato.atraso}d)`);
  return { enviado: true };
}

export async function processarProvedor(tenant, { simular = false } = {}) {
  if (!tenant.avisoSuspensaoTemplate) {
    return { erro: 'Nenhum template de aviso de suspensão configurado.' };
  }

  // Igual aos lembretes: a prévia roda sempre, o envio não roda contra número
  // banido, restrito ou com qualidade no vermelho.
  if (!simular) {
    const impedimento = await motivoParaNaoDisparar(tenant);
    if (impedimento) {
      console.warn(`[suspensao] ${tenant.nome}: envio cancelado — ${impedimento}`);
      return { erro: `Envio cancelado: ${impedimento}.` };
    }
  }

  const codigos = String(tenant.avisoSuspensaoStatus || '')
    .split(/[,;\s]+/).map(x => x.trim()).filter(Boolean);
  if (!codigos.length) {
    return { erro: 'Nenhum código de status de bloqueio configurado — sem isso o aviso não sabe quem está cortado por falta de pagamento.' };
  }

  const sgp = criarSgp(tenant);
  if (!sgp || typeof sgp.listarSuspensosParaAviso !== 'function') {
    return { erro: 'Este SGP não sabe listar quem está com a internet cortada.' };
  }

  let candidatos;
  try {
    candidatos = await sgp.listarSuspensosParaAviso(codigos);
  } catch (err) {
    console.error(`[suspensao] Erro ao consultar o SGP de ${tenant.nome}:`, err.message);
    return { erro: `Consulta ao SGP falhou: ${err.message}` };
  }

  const maxDias = Number(tenant.avisoSuspensaoMaxDias) || MAX_DIAS_PADRAO;
  const { aptos, descartados } = peneirar(candidatos, { maxDias });

  // Uma vez por fatura. A varredura roda todo dia e o cliente segue cortado no
  // mesmo título por semanas — sem esta trava ele receberia o mesmo aviso
  // todos os dias, pago, até pagar ou bloquear o número do provedor.
  const ids = aptos.map(c => String(c.fatura.id));
  const jaAvisados = ids.length
    ? new Set((await db.select({ tituloId: lembreteFaturaEnviados.tituloId })
        .from(lembreteFaturaEnviados)
        .where(and(
          eq(lembreteFaturaEnviados.tenantId, tenant.id),
          eq(lembreteFaturaEnviados.tipo, 'suspensa'),
          inArray(lembreteFaturaEnviados.tituloId, ids),
        ))).map(r => r.tituloId))
    : new Set();

  const novos = aptos.filter(c => !jaAvisados.has(String(c.fatura.id)));

  const resultado = {
    simulacao: simular,
    cortados: candidatos.length,
    aptos: aptos.length,
    jaAvisados: aptos.length - novos.length,
    enviados: 0,
    previa: simular ? [] : undefined,
    descartados,
    falhas: [],
  };

  for (const candidato of novos) {
    try {
      const r = await enviarAviso(tenant, candidato, { simular });
      if (r.simulado) {
        resultado.previa.push(r);
      } else if (r.enviado) {
        resultado.enviados++;
        // Só marca depois de enviar de verdade: marcar na simulação faria o
        // cliente nunca receber o aviso de verdade.
        await db.insert(lembreteFaturaEnviados)
          .values({ tenantId: tenant.id, tituloId: String(candidato.fatura.id), tipo: 'suspensa' })
          .onConflictDoNothing();
      }
    } catch (err) {
      console.error(`[suspensao] Falha ao avisar ${candidato.clienteNome}:`, err.message);
      resultado.falhas.push(`${candidato.clienteNome}: ${err.message}`);
    }
  }

  return resultado;
}

async function processarTodos() {
  const provedores = await db.select().from(tenants)
    .where(and(eq(tenants.ativo, true), eq(tenants.avisoSuspensaoAtivo, true)));

  for (const tenant of provedores) {
    try {
      const r = await processarProvedor(tenant);
      if (r.erro) console.warn(`[suspensao] ${tenant.nome}: ${r.erro}`);
    } catch (err) {
      console.error(`[suspensao] Erro no provedor ${tenant.nome}:`, err.message);
    }
  }
}

export function agendarAvisoSuspensao() {
  let ultimaExecucao = null;

  setInterval(() => {
    const agora = new Date();
    const hoje = agora.toISOString().slice(0, 10);
    // 13:00 UTC ~= 10:00 horário de Brasília. Uma hora depois dos lembretes de
    // fatura, de propósito: o corte do SGP roda de madrugada, e separar os dois
    // deixa o log de cada um legível quando algo dá errado.
    if (agora.getUTCHours() === 13 && ultimaExecucao !== hoje) {
      ultimaExecucao = hoje;
      processarTodos().catch(err => console.error('[suspensao] Erro geral:', err.message));
    }
  }, 15 * 60 * 1000);

  console.log('[suspensao] Cron de aviso de internet suspensa agendado (diário ~10h horário de Brasília)');
}
