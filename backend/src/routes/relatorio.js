import { Router } from 'express';
import { db } from '../db/index.js';
import { conversas, mensagens, clientes, tenants, npsRespostas, acoesBot, lembreteProblemas } from '../db/schema.js';
import { eq, and, or, gte, lt, isNotNull, isNull, count, desc, sql } from 'drizzle-orm';
import { autenticar, apenasAdmin } from '../middleware/auth.js';
import { dentroDoHorario } from '../services/horarios.js';
import { cobrancaDoTenant } from '../services/custoMeta.js';

const router = Router();
router.use(autenticar, apenasAdmin);

router.get('/', async (req, res) => {
  const mes = req.query.mes || new Date().toISOString().slice(0, 7);
  const tenantId = req.user.role === 'superadmin'
    ? req.query.tenantId
    : req.user.tenantId;

  if (!tenantId) return res.status(400).json({ erro: 'tenantId obrigatório' });

  const [ano, m] = mes.split('-').map(Number);
  const inicio = new Date(ano, m - 1, 1);
  const fim    = new Date(ano, m, 1);

  const baseConv = and(
    eq(conversas.tenantId, tenantId),
    gte(conversas.iniciadaEm, inicio),
    lt(conversas.iniciadaEm, fim),
  );

  const [{ total }] = await db
    .select({ total: count() })
    .from(conversas)
    .where(baseConv);

  // Atendimento humano é atendente do painel OU alguém respondendo pelo
  // aparelho, na coexistência. Só o agenteId contava antes, e por isso o
  // Mataverde aparecia com 7% quando uma pessoa tinha atendido muito mais.
  const atendidaPorPessoa = or(isNotNull(conversas.agenteId), eq(conversas.atendidaNoCelular, true));

  const [{ comHumano }] = await db
    .select({ comHumano: count() })
    .from(conversas)
    .where(and(baseConv, atendidaPorPessoa));

  // Quantas foram atendidas SÓ pelo celular: é o trabalho que o painel não
  // enxergava, e o dono merece ver separado.
  const [{ soNoCelular }] = await db
    .select({ soNoCelular: count() })
    .from(conversas)
    .where(and(baseConv, eq(conversas.atendidaNoCelular, true), isNull(conversas.agenteId)));

  const [{ novosContatos }] = await db
    .select({ novosContatos: count() })
    .from(clientes)
    .where(and(
      eq(clientes.tenantId, tenantId),
      gte(clientes.criadoEm, inicio),
      lt(clientes.criadoEm, fim),
    ));

  const [{ totalMensagens }] = await db
    .select({ totalMensagens: count() })
    .from(mensagens)
    .innerJoin(conversas, eq(mensagens.conversaId, conversas.id))
    .where(and(
      eq(conversas.tenantId, tenantId),
      gte(mensagens.enviadaEm, inicio),
      lt(mensagens.enviadaEm, fim),
      eq(mensagens.origem, 'cliente'),
    ));

  const motivosRows = await db
    .select({ motivo: conversas.motivoHandoff, qt: count() })
    .from(conversas)
    .where(and(baseConv, isNotNull(conversas.motivoHandoff)))
    .groupBy(conversas.motivoHandoff)
    .orderBy(desc(count()))
    .limit(1);

  const diasRows = await db
    .select({
      dia: sql`DATE(${conversas.iniciadaEm} AT TIME ZONE 'America/Sao_Paulo')`.as('dia'),
      qt: count(),
    })
    .from(conversas)
    .where(baseConv)
    .groupBy(sql`DATE(${conversas.iniciadaEm} AT TIME ZONE 'America/Sao_Paulo')`)
    .orderBy(desc(count()))
    .limit(1);

  // O que a Meta cobrou, pela contagem dela. O recorte de mês é o do servidor:
  // a Meta vira a cota no fuso da conta de mensagens, que a API não entrega com
  // o nosso token, então no primeiro e no último dia do mês pode divergir um
  // pouco. Dentro do mês o número é o dela.
  const cobranca = await cobrancaDoTenant(tenantId, inicio, fim);

  // Converte contagem em reais com a tarifa que o provedor cadastrou. Sem
  // tarifa nao estima: quem paga a Meta e o provedor, por meio de um parceiro
  // que poe a margem dele, entao so ele sabe o preco — esta na fatura dele.
  // Chutar um valor aqui daria um numero que parece oficial e nao e.
  const [tarifas] = await db
    .select({ servico: tenants.custoMsgServico, utilidade: tenants.custoMsgUtilidade })
    .from(tenants).where(eq(tenants.id, tenantId)).limit(1);

  const pServico   = Number(tarifas?.servico) || 0;
  const pUtilidade = Number(tarifas?.utilidade) || 0;
  cobranca.temTarifa = pServico > 0 || pUtilidade > 0;
  cobranca.valor = cobranca.temTarifa
    ? cobranca.cobradasServico * pServico + cobranca.cobradasUtilidade * pUtilidade
    : null;
  // As categorias sem tarifa cadastrada ficam de fora da soma; dizer quantas
  // sao evita o provedor conferir com a fatura e achar que o painel errou.
  cobranca.foraDaConta = (pServico > 0 ? 0 : cobranca.cobradasServico)
    + (pUtilidade > 0 ? 0 : cobranca.cobradasUtilidade)
    + cobranca.cobradasOutras;

  res.json({
    mes,
    total:           Number(total),
    comHumano:       Number(comHumano),
    botResolvido:    Number(total) - Number(comHumano),
    novosContatos:   Number(novosContatos),
    totalMensagens:  Number(totalMensagens),
    soNoCelular:     Number(soNoCelular),
    motivoPrincipal: motivosRows[0]?.motivo ?? null,
    cobranca,
    diaMaisMovimentado: diasRows[0]
      ? { dia: diasRows[0].dia, total: Number(diasRows[0].qt) }
      : null,
  });
});

// O que o ISPDesk entregou ao provedor no período, em resultado e não em
// volume. É a tela que o dono olha para saber se a mensalidade se paga.
//
// "Resolvido pelo assistente" é estrito de propósito: conversa encerrada, sem
// transferência pedida e sem atendente ter assumido. O Relatório conta como
// resolvida qualquer conversa que nenhum atendente pegou — inclusive as que o
// bot transferiu e ficaram esperando — e aqui o número precisa resistir a
// quem duvidar dele.
const MINUTOS_POR_ATENDIMENTO = 8;

// Clientes cujo número não recebe o lembrete de fatura — para o provedor
// corrigir o cadastro no SGP.
router.get('/numeros-problema', async (req, res) => {
  const tenantId = req.user.role === 'superadmin' ? req.query.tenantId : req.user.tenantId;
  if (!tenantId) return res.status(400).json({ erro: 'tenantId obrigatório' });
  const linhas = await db.select().from(lembreteProblemas)
    .where(eq(lembreteProblemas.tenantId, tenantId))
    .orderBy(desc(lembreteProblemas.atualizadoEm))
    .limit(2000);
  res.json(linhas);
});

// "Já corrigi": tira da lista. Se o número continuar ruim, o próximo lembrete
// põe de volta.
router.delete('/numeros-problema/:id', async (req, res) => {
  const tenantId = req.user.role === 'superadmin' ? req.query.tenantId : req.user.tenantId;
  await db.delete(lembreteProblemas)
    .where(and(eq(lembreteProblemas.id, req.params.id), eq(lembreteProblemas.tenantId, tenantId)));
  res.json({ ok: true });
});

router.get('/resultados', async (req, res) => {
  const tenantId = req.user.role === 'superadmin' ? req.query.tenantId : req.user.tenantId;
  if (!tenantId) return res.status(400).json({ erro: 'tenantId obrigatório' });

  const dias = [7, 30, 90].includes(Number(req.query.dias)) ? Number(req.query.dias) : 30;
  const desde = new Date(Date.now() - dias * 24 * 60 * 60 * 1000);

  const [tenant] = await db.select({ horarios: tenants.horarios })
    .from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  let horarios = tenant?.horarios || null;
  if (typeof horarios === 'string') { try { horarios = JSON.parse(horarios); } catch { horarios = null; } }

  const convs = await db.select({
    iniciadaEm: conversas.iniciadaEm,
    status: conversas.status,
    agenteId: conversas.agenteId,
    atendidaNoCelular: conversas.atendidaNoCelular,
    motivoHandoff: conversas.motivoHandoff,
  }).from(conversas)
    .where(and(eq(conversas.tenantId, tenantId), gte(conversas.iniciadaEm, desde)));

  const encerradas = convs.filter(c => c.status === 'encerrada');
  const resolvidasBot = encerradas.filter(c => !c.agenteId && !c.atendidaNoCelular && !c.motivoHandoff).length;
  // Só faz sentido com expediente configurado; sem ele tudo é "dentro".
  const foraDoHorario = horarios?.dias
    ? convs.filter(c => c.iniciadaEm && !dentroDoHorario(horarios, new Date(c.iniciadaEm))).length
    : null;

  const daConversa = and(eq(conversas.tenantId, tenantId), gte(mensagens.enviadaEm, desde), eq(mensagens.origem, 'bot'));
  const [msgs] = await db.select({
    respondidas: sql`count(*) filter (where ${mensagens.conteudo} not like '[Sistema]%')`,
    lembretes: sql`count(*) filter (where ${mensagens.conteudo} like '[Sistema] Lembrete de fatura%')`,
  }).from(mensagens)
    .innerJoin(conversas, eq(mensagens.conversaId, conversas.id))
    .where(daConversa);

  const [{ contratos }] = await db.select({ contratos: count() }).from(conversas)
    .where(and(
      eq(conversas.tenantId, tenantId),
      eq(conversas.contratoStatus, 'assinado'),
      gte(conversas.contratoEnviadoEm, desde),
    ));

  const notas = await db.select({ categoria: npsRespostas.categoria }).from(npsRespostas)
    .where(and(
      eq(npsRespostas.tenantId, tenantId),
      gte(npsRespostas.respondidoEm, desde),
      isNotNull(npsRespostas.nota),
    ));
  const promotores = notas.filter(n => n.categoria === 'promotor').length;
  const detratores = notas.filter(n => n.categoria === 'detrator').length;

  const acoes = await db.select({ acao: acoesBot.acao, qt: count() }).from(acoesBot)
    .where(and(eq(acoesBot.tenantId, tenantId), gte(acoesBot.criadoEm, desde)))
    .groupBy(acoesBot.acao);
  const qtAcao = a => Number(acoes.find(x => x.acao === a)?.qt || 0);
  // Segunda via e desbloqueio só passaram a ser registrados agora; a tela
  // precisa dizer desde quando, senão "3 desbloqueios em 90 dias" engana.
  const [{ primeira }] = await db.select({ primeira: sql`min(${acoesBot.criadoEm})` })
    .from(acoesBot).where(eq(acoesBot.tenantId, tenantId));

  res.json({
    dias,
    atendimentos: convs.length,
    encerrados: encerradas.length,
    resolvidosBot: resolvidasBot,
    horasPoupadas: Math.round((resolvidasBot * MINUTOS_POR_ATENDIMENTO) / 60),
    minutosPorAtendimento: MINUTOS_POR_ATENDIMENTO,
    foraDoHorario,
    mensagensRespondidas: Number(msgs?.respondidas || 0),
    lembretesFatura: Number(msgs?.lembretes || 0),
    contratosAssinados: Number(contratos),
    segundasVias: qtAcao('segunda_via'),
    desbloqueios: qtAcao('desbloqueio'),
    acoesRegistradasDesde: primeira || null,
    nps: notas.length
      ? { score: Math.round(((promotores - detratores) / notas.length) * 100), respostas: notas.length }
      : null,
  });
});

export default router;
