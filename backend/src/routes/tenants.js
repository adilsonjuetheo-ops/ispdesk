import { Router } from 'express';
import { db } from '../db/index.js';
import { tenants, tenantUsers, conversas, usoTokensIa, mensagens } from '../db/schema.js';
import { eq, count, and, gte } from 'drizzle-orm';
import { autenticar, apenasSuper, invalidarSessoesDoTenant } from '../middleware/auth.js';
import { proximoVencimento } from '../services/vencimento.js';
import { custoDolares, custoSemCacheDolares } from '../config/precosIa.js';
import crypto from 'crypto';
import { getLimite, getUso, getMes } from '../services/limites.js';
import { buscarContextoSgp, buscarContextoPorDocumentoSgp, criarSgp } from '../services/sgp.js';
import { processarProvedor as processarLembretesProvedor, testarClienteEspecifico } from '../jobs/lembreteFaturas.js';
import { desconectarNumeroPrincipal } from './whatsapp.js';
import { processarProvedor as processarSuspensaoProvedor } from '../jobs/avisoSuspensao.js';
import { dispararAviso } from '../services/disparoInformativo.js';
import { diagnosticar } from '../services/diagnostico.js';

// Tarifa de mensagem vinda do formulario. O provedor digita "0,035" porque e
// assim que o numero aparece na fatura dele; guardar com virgula faria Number()
// devolver NaN e o painel mostrar "R$ NaN". Qualquer coisa que nao seja numero
// positivo volta como null, que e o estado "nao sei a tarifa" — e nesse estado
// o painel mostra contagem em vez de inventar reais.
function tarifa(valor) {
  if (valor === undefined) return undefined;
  const limpo = String(valor ?? '').trim().replace(',', '.');
  if (!limpo) return null;
  const n = Number(limpo);
  return Number.isFinite(n) && n > 0 ? String(n) : null;
}

const router = Router();

// O D4Sign mostra o cofre como uma URL de painel, e é ela que a pessoa copia:
// https://secure.d4sign.com.br/desk/cofres/1751269/<uuid>.html
// O código monta `documents/{cofre}/upload`, então a URL inteira vira um
// endereço quebrado e o envio de contrato falha sem dizer por quê. Já aconteceu
// em produção — extrair o UUID aqui é mais barato que explicar o formato.
function extrairUuid(valor) {
  const txt = String(valor || '').trim();
  const m = txt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return m ? m[0] : txt;
}

function normalizarAssinaturaExtra(extra) {
  if (!extra || typeof extra !== 'object') return null;
  const limpo = { ...extra };
  if (limpo.cofreUuid) limpo.cofreUuid = extrairUuid(limpo.cofreUuid);
  return Object.keys(limpo).length ? limpo : null;
}

const CAMPOS_TENANT_SEGUROS = {
  id: tenants.id,
  slug: tenants.slug,
  nome: tenants.nome,
  nomeFantasia: tenants.nomeFantasia,
  logoUrl: tenants.logoUrl,
  corPrimaria: tenants.corPrimaria,
  nomeAssistente: tenants.nomeAssistente,
  chamadoSetorPadrao: tenants.chamadoSetorPadrao,
  mensagemBoasVindas: tenants.mensagemBoasVindas,
  boasVindasQuando: tenants.boasVindasQuando,
  plano: tenants.plano,
  ativo: tenants.ativo,
};

// rota de auto-consulta: admin/agente pode ver seu próprio tenant
router.get('/me', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  const consulta = req.user.role === 'admin'
    ? db.select().from(tenants)
    : db.select(CAMPOS_TENANT_SEGUROS).from(tenants);
  const [tenant] = await consulta.where(eq(tenants.id, req.user.tenantId)).limit(1);
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
  res.json(tenant);
});

// horário de atendimento — leitura pública (webhook precisa)
router.get('/me/horarios', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  const [tenant] = await db.select({ horarios: tenants.horarios }).from(tenants)
    .where(eq(tenants.id, req.user.tenantId)).limit(1);
  res.json(tenant?.horarios || null);
});

router.put('/me/horarios', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  if (req.user.role !== 'admin') return res.status(403).json({ erro: 'Apenas admins' });
  const { horarios } = req.body;
  await db.update(tenants).set({ horarios: JSON.stringify(horarios), atualizadoEm: new Date() })
    .where(eq(tenants.id, req.user.tenantId));
  res.json({ horarios });
});

router.get('/me/uso-ia', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  const [tenant] = await db.select({ plano: tenants.plano }).from(tenants)
    .where(eq(tenants.id, req.user.tenantId)).limit(1);
  const contagem = await getUso(req.user.tenantId);
  const limite = getLimite(tenant?.plano);
  const percentual = Math.floor((contagem / limite) * 100);
  res.json({ contagem, limite, percentual, mes: getMes() });
});

// Verificação de saúde sob demanda. Fica antes do `router.use(apenasSuper)` lá
// embaixo, senão o admin do provedor levaria 403 — o mesmo tropeço que já houve
// com os atalhos.
router.get('/me/diagnostico', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  if (req.user.role !== 'admin') return res.status(403).json({ erro: 'Apenas administradores' });
  try {
    res.json(await diagnosticar(req.user.tenantId));
  } catch (err) {
    console.error('[diagnostico] Falha:', err.message);
    res.status(500).json({ erro: 'Não foi possível concluir a verificação.' });
  }
});

// rota de edição própria: admin pode editar seu tenant
router.put('/me', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  if (req.user.role !== 'admin') return res.status(403).json({ erro: 'Apenas admins podem editar' });
  const {
    nome, nomeFantasia, logoUrl, corPrimaria,
    cnpj, telefone, whatsappContato, email, website,
    endereco, cidade, uf, cep,
    whatsappNumberId, whatsappToken, systemPrompt, nomeAssistente,
    mensagemBoasVindas, boasVindasQuando, chamadoSetorPadrao,
    sgpTipo, sgpApiUrl, sgpApiKey, exigirDocumento,
    assinaturaTipo, assinaturaToken, assinaturaExtra,
    lembreteFaturaAtivo, lembreteFaturaTemplatePre, lembreteFaturaTemplatePos, lembreteFaturaIdioma,
    lembreteFaturaLinkAssinante, lembreteFaturaDiasPos, contratoModelo, desbloqueioPrazo,
    avisoSuspensaoAtivo, avisoSuspensaoTemplate, avisoSuspensaoStatus, avisoSuspensaoMaxDias,
    encerrarHumanoPorInatividade, encerrarSemAtendente, encerrarFilaPorInatividade, respostaLembrete, recebedoresLegitimos,
    horasInatividade, aceitaPix, npsAtivo, numerosIgnorados,
    custoMsgServico, custoMsgUtilidade,
  } = req.body;

  // Dia 0 seria "no vencimento", que é o que o lembrete pré já cobre, e um
  // prazo gigante mandaria cobrança de dívida antiga como se fosse recente.
  const diasPos = Math.min(Math.max(Number(lembreteFaturaDiasPos) || 5, 1), 90);
  // Teto do atraso que ainda vale aviso de suspensão. Mínimo 1 (dia nenhum não
  // faria sentido: o cliente só é cortado depois de vencer) e máximo 365 —
  // acima de um ano não é mais cobrança, é cadastro morto.
  const maxDiasSuspensao = Math.min(Math.max(Math.round(Number(avisoSuspensaoMaxDias)) || 30, 1), 365);
  const [tenant] = await db.update(tenants)
    .set({
      nome, nomeFantasia, logoUrl, corPrimaria,
      cnpj, telefone, whatsappContato, email, website,
      endereco, cidade, uf, cep,
      whatsappNumberId, whatsappToken, systemPrompt, nomeAssistente,
      mensagemBoasVindas, boasVindasQuando, chamadoSetorPadrao,
      sgpTipo, sgpApiUrl, sgpApiKey,
      exigirDocumento: !!exigirDocumento,
      assinaturaTipo: assinaturaTipo || null,
      assinaturaToken: assinaturaToken || null,
      assinaturaExtra: normalizarAssinaturaExtra(assinaturaExtra),
      contratoModelo: contratoModelo === 'dedicado' ? 'dedicado' : 'residencial',
      desbloqueioPrazo: desbloqueioPrazo?.trim() || null,
      lembreteFaturaAtivo: !!lembreteFaturaAtivo,
      lembreteFaturaTemplatePre: lembreteFaturaTemplatePre || null,
      lembreteFaturaTemplatePos: lembreteFaturaTemplatePos || null,
      lembreteFaturaIdioma: lembreteFaturaIdioma || 'pt_BR',
      lembreteFaturaLinkAssinante: lembreteFaturaLinkAssinante?.trim() || null,
      lembreteFaturaDiasPos: diasPos,
      avisoSuspensaoAtivo: !!avisoSuspensaoAtivo,
      avisoSuspensaoTemplate: avisoSuspensaoTemplate?.trim() || null,
      // Em CAIXA ALTA e sem espaço: é código de status do SGP ('CA'), e um
      // 'ca ' digitado com espaço nunca casaria com o que o SGP devolve.
      avisoSuspensaoStatus: (avisoSuspensaoStatus || '')
        .split(/[,;\s]+/).map(x => x.trim().toUpperCase()).filter(Boolean).join(',') || null,
      avisoSuspensaoMaxDias: maxDiasSuspensao,
      encerrarHumanoPorInatividade: encerrarHumanoPorInatividade !== false,
      encerrarSemAtendente: encerrarSemAtendente !== false,
      encerrarFilaPorInatividade: encerrarFilaPorInatividade !== false,
      respostaLembrete: respostaLembrete?.trim() || null,
      recebedoresLegitimos: recebedoresLegitimos?.trim() || null,
      horasInatividade: Math.min(Math.max(Math.round(Number(horasInatividade)) || 4, 1), 24),
      aceitaPix: aceitaPix !== false,
      npsAtivo: npsAtivo !== false,
      numerosIgnorados: numerosIgnorados?.trim() || null,
      custoMsgServico:   tarifa(custoMsgServico),
      custoMsgUtilidade: tarifa(custoMsgUtilidade),
      atualizadoEm: new Date(),
    })
    .where(eq(tenants.id, req.user.tenantId))
    .returning();
  res.json(tenant);
});

// Testa conexão com SGP configurado no tenant
router.post('/me/testar-sgp', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  if (req.user.role !== 'admin') return res.status(403).json({ erro: 'Apenas admins' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, req.user.tenantId)).limit(1);
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
  if (!tenant.sgpTipo || !tenant.sgpApiKey) {
    return res.status(400).json({ erro: 'SGP não configurado' });
  }

  const { telefone, documento } = req.body;
  if (!telefone && !documento) {
    return res.status(400).json({ erro: 'Informe um telefone ou CPF/CNPJ para teste' });
  }

  try {
    const resultado = documento
      ? await buscarContextoPorDocumentoSgp(tenant, documento)
      : await buscarContextoSgp(tenant, telefone);
    res.json({ ok: true, resultado });
  } catch (err) {
    res.status(502).json({ ok: false, erro: err.message });
  }
});

// Quem está com a internet bloqueada agora, direto do sistema do provedor.
//
// NÃO manda mensagem nenhuma: é só leitura. Existe porque o código que o SGP
// usa para "bloqueado" muda de instalação para instalação, e disparar template
// no código errado é mandar cobrança para cliente em dia. Sem `codigos`,
// devolve só quantos contratos ativos existem em cada status; com `codigos`,
// devolve também a lista daqueles, para conferir caso a caso antes de ligar
// qualquer disparo.
router.post('/me/contratos-bloqueados', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  if (req.user.role !== 'admin') return res.status(403).json({ erro: 'Apenas admins' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, req.user.tenantId)).limit(1);
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
  if (!tenant.sgpTipo || !tenant.sgpApiKey) {
    return res.status(400).json({ erro: 'SGP não configurado' });
  }

  const sgp = criarSgp(tenant);
  if (!sgp || typeof sgp.listarContratosBloqueados !== 'function') {
    return res.status(400).json({ erro: 'Este SGP não sabe listar contratos bloqueados' });
  }

  const codigos = Array.isArray(req.body?.codigos) ? req.body.codigos.map(String) : [];

  try {
    const resultado = await sgp.listarContratosBloqueados(codigos);
    if (resultado?.suportado === false) {
      return res.status(400).json({ erro: `Adaptador ${tenant.sgpTipo} ainda não lista contratos bloqueados` });
    }
    // A lista pode ser grande; a resposta leva só uma amostra para conferência.
    res.json({
      ok: true,
      ativos: resultado.ativos,
      porStatus: resultado.porStatus,
      encontrados: resultado.contratos.length,
      amostra: resultado.contratos.slice(0, 20),
    });
  } catch (err) {
    res.status(502).json({ ok: false, erro: err.message });
  }
});

// Dispara manualmente o job de lembretes de fatura para o próprio provedor
// (envia templates de verdade — mesmo processo que roda automaticamente às 9h)
router.post('/me/testar-lembretes', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  if (req.user.role !== 'admin') return res.status(403).json({ erro: 'Apenas admins' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, req.user.tenantId)).limit(1);
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
  if (!tenant.lembreteFaturaAtivo) {
    return res.status(400).json({ erro: 'Lembretes automáticos não estão ativados para este provedor' });
  }

  try {
    // simular: roda as duas consultas de vencimento de verdade e monta as
    // variáveis, mas não envia nada. É o que permite conferir se o SGP está
    // devolvendo os títulos certos sem usar cliente real como cobaia.
    const resultado = await processarLembretesProvedor(tenant, { simular: req.body?.simular === true });
    res.json({ ok: true, resultado });
  } catch (err) {
    res.status(502).json({ ok: false, erro: err.message });
  }
});

// Varredura do aviso de internet suspensa, sob demanda.
//
// Com `simular: true` consulta o SGP de verdade, aplica todos os filtros e
// devolve a lista de quem receberia — sem mandar nada. É o jeito de conferir o
// código de status antes do primeiro disparo: se a prévia trouxer alguém que
// está em dia, o código configurado está errado.
router.post('/me/testar-aviso-suspensao', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  if (req.user.role !== 'admin') return res.status(403).json({ erro: 'Apenas admins' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, req.user.tenantId)).limit(1);
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });

  try {
    const resultado = await processarSuspensaoProvedor(tenant, { simular: req.body?.simular !== false });
    res.json({ ok: true, resultado });
  } catch (err) {
    res.status(502).json({ ok: false, erro: err.message });
  }
});

// Aviso informativo de uma via para a base (hoje: a mudança de número).
//
// Simula por padrão. Só envia com `simular: false` explícito, e mesmo assim
// em lote limitado: a base inteira de uma vez num número sem reputação é como
// a Express perdeu a conta anterior. As conversas abertas por este disparo
// nascem com o bot silenciado — é recado, não convite para conversa.
router.post('/me/aviso-informativo', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  if (req.user.role !== 'admin') return res.status(403).json({ erro: 'Apenas admins' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, req.user.tenantId)).limit(1);
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });

  const { template, limite } = req.body || {};
  if (!template) return res.status(400).json({ erro: 'Informe o nome do template aprovado' });

  try {
    const resultado = await dispararAviso(tenant, {
      template,
      limite: Math.min(Math.max(Number(limite) || 80, 1), 250),
      simular: req.body?.simular !== false,
    });
    res.json({ ok: !resultado.erro, resultado });
  } catch (err) {
    res.status(502).json({ ok: false, erro: err.message });
  }
});

// Dispara o envio de um lembrete de fatura pra um cliente específico (por
// CPF/CNPJ), independente da data de vencimento — útil pra validar o envio.
router.post('/me/testar-lembretes-cliente', autenticar, async (req, res) => {
  if (!req.user.tenantId) return res.status(403).json({ erro: 'Sem tenant' });
  if (req.user.role !== 'admin') return res.status(403).json({ erro: 'Apenas admins' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, req.user.tenantId)).limit(1);
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
  if (!tenant.lembreteFaturaAtivo) {
    return res.status(400).json({ erro: 'Lembretes automáticos não estão ativados para este provedor' });
  }

  const { documento, tipo } = req.body;
  if (!documento) return res.status(400).json({ erro: 'Informe o CPF/CNPJ do cliente' });
  if (!['pre', 'pos'].includes(tipo)) return res.status(400).json({ erro: 'Tipo deve ser "pre" ou "pos"' });

  try {
    const resultado = await testarClienteEspecifico(tenant, documento, tipo);
    res.json({ ok: true, resultado });
  } catch (err) {
    res.status(502).json({ ok: false, erro: err.message });
  }
});

router.use(autenticar, apenasSuper);

router.get('/', async (req, res) => {
  const rows = await db.select(CAMPOS_TENANT_SEGUROS).from(tenants).orderBy(tenants.criadoEm);
  res.json(rows);
});

// Falhas de entrega por provedor, das últimas 24h. Precisa vir antes de '/:id'.
//
// Existe porque os três incidentes de outubro — limite de IA estourado, boleto
// sem código e pagamento bloqueado — tinham sinal claro no servidor e nenhum
// chegou a ninguém: foram descobertos por reclamação de cliente.
router.get('/falhas-envio', async (req, res) => {
  const desde = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const linhas = await db
    .select({
      tenantId: conversas.tenantId,
      nome: tenants.nome,
      erro: mensagens.erro,
      enviadaEm: mensagens.enviadaEm,
    })
    .from(mensagens)
    .innerJoin(conversas, eq(conversas.id, mensagens.conversaId))
    .leftJoin(tenants, eq(tenants.id, conversas.tenantId))
    .where(and(eq(mensagens.status, 'falhou'), gte(mensagens.enviadaEm, desde)));

  const porProvedor = new Map();
  for (const l of linhas) {
    const atual = porProvedor.get(l.tenantId)
      || { tenantId: l.tenantId, nome: l.nome || '(removido)', total: 0, ultima: null, motivo: null };
    atual.total += 1;
    if (!atual.ultima || l.enviadaEm > atual.ultima) {
      atual.ultima = l.enviadaEm;
      atual.motivo = l.erro;
    }
    porProvedor.set(l.tenantId, atual);
  }

  res.json([...porProvedor.values()].sort((a, b) => b.total - a.total));
});

// Consumo da API de IA por provedor. Precisa vir antes de '/:id', senão o
// Express casa 'consumo-ia' como se fosse um id de provedor.
//
// Devolve o custo real e o que teria custado sem cache: o total sozinho sobe
// junto com o movimento, e sem a comparação não dá para saber se a separação
// do prompt está economizando ou se só entrou mais gente conversando.
router.get('/consumo-ia', async (req, res) => {
  const dias = Math.min(Math.max(Number(req.query.dias) || 30, 1), 180);
  const corte = new Date(Date.now() - dias * 24 * 60 * 60 * 1000)
    .toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

  const linhas = await db
    .select({
      tenantId: usoTokensIa.tenantId,
      nome: tenants.nome,
      plano: tenants.plano,
      modelo: usoTokensIa.modelo,
      chamadas: usoTokensIa.chamadas,
      entrada: usoTokensIa.entrada,
      saida: usoTokensIa.saida,
      cacheEscrito: usoTokensIa.cacheEscrito,
      cacheLido: usoTokensIa.cacheLido,
    })
    .from(usoTokensIa)
    .leftJoin(tenants, eq(tenants.id, usoTokensIa.tenantId))
    .where(gte(usoTokensIa.dia, corte));

  const porProvedor = new Map();
  for (const l of linhas) {
    const atual = porProvedor.get(l.tenantId) || {
      tenantId: l.tenantId, nome: l.nome || '(removido)', plano: l.plano,
      chamadas: 0, entrada: 0, saida: 0, cacheEscrito: 0, cacheLido: 0,
      custo: 0, custoSemCache: 0, modelos: [],
    };
    atual.chamadas += l.chamadas || 0;
    atual.entrada += l.entrada || 0;
    atual.saida += l.saida || 0;
    atual.cacheEscrito += l.cacheEscrito || 0;
    atual.cacheLido += l.cacheLido || 0;
    atual.custo += custoDolares(l) || 0;
    atual.custoSemCache += custoSemCacheDolares(l) || 0;
    if (!atual.modelos.includes(l.modelo)) atual.modelos.push(l.modelo);
    porProvedor.set(l.tenantId, atual);
  }

  const provedores = [...porProvedor.values()].sort((a, b) => b.custo - a.custo);
  const total = provedores.reduce((acc, p) => ({
    custo: acc.custo + p.custo,
    custoSemCache: acc.custoSemCache + p.custoSemCache,
    chamadas: acc.chamadas + p.chamadas,
  }), { custo: 0, custoSemCache: 0, chamadas: 0 });

  res.json({ dias, desde: corte, provedores, total });
});

router.post('/', async (req, res) => {
  // A lista aqui precisa acompanhar a do PUT. Enquanto sgpTipo faltava, provedor
  // criado já com o SGP preenchido nascia sem tipo — e sem tipo o ai.js trata o
  // provedor como se não tivesse SGP: some o contexto do cliente, somem as
  // ferramentas e some a ordem de pedir CPF. O bot passa a improvisar.
  const { slug, nome, nomeFantasia, logoUrl, corPrimaria,
          cnpj, telefone, whatsappContato, email, website,
          endereco, cidade, uf, cep,
          whatsappNumberId, whatsappToken,
          systemPrompt, nomeAssistente, sgpTipo, sgpApiUrl, sgpApiKey, plano } = req.body;

  if (!slug || !nome || !systemPrompt) {
    return res.status(400).json({ erro: 'slug, nome e systemPrompt são obrigatórios' });
  }

  const webhookVerifyToken = crypto.randomBytes(20).toString('hex');

  try {
    const [tenant] = await db.insert(tenants).values({
      slug, nome, nomeFantasia, logoUrl, corPrimaria,
      cnpj, telefone, whatsappContato, email, website,
      endereco, cidade, uf, cep,
      whatsappNumberId: whatsappNumberId || null,
      whatsappToken: whatsappToken || null,
      webhookVerifyToken, systemPrompt, nomeAssistente, sgpTipo, sgpApiUrl, sgpApiKey, plano,
    }).returning();

    res.status(201).json(tenant);
  } catch (err) {
    if (err.code === '23505') {
      const campo = err.constraint?.includes('whatsapp') ? 'Número de WhatsApp' : 'Slug';
      return res.status(409).json({ erro: `${campo} já está em uso por outro provedor` });
    }
    console.error('[tenants] Erro ao criar provedor:', err);
    res.status(500).json({ erro: 'Erro ao criar provedor' });
  }
});

router.get('/:id', async (req, res) => {
  const [tenant] = await db.select().from(tenants)
    .where(eq(tenants.id, req.params.id)).limit(1);
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });

  const agentes = await db.select({
    id: tenantUsers.id,
    nome: tenantUsers.nome,
    email: tenantUsers.email,
    role: tenantUsers.role,
    ativo: tenantUsers.ativo,
    criadoEm: tenantUsers.criadoEm,
  }).from(tenantUsers).where(eq(tenantUsers.tenantId, req.params.id));

  res.json({ ...tenant, agentes });
});

router.put('/:id', async (req, res) => {
  const {
    slug, nome, nomeFantasia, logoUrl, corPrimaria,
    cnpj, telefone, whatsappContato, email, website,
    endereco, cidade, uf, cep,
    whatsappNumberId, whatsappToken,
    systemPrompt, nomeAssistente, sgpTipo, sgpApiUrl, sgpApiKey, plano, ativo,
    // Faltavam aqui: o super admin editava o provedor e esses campos voltavam
    // em branco, porque só a rota do próprio provedor os aceitava. Quem
    // configura pelo super admin não tinha como preencher nem percebia.
    chamadoSetorPadrao, mensagemBoasVindas, boasVindasQuando,
  } = req.body;

  try {
    const [tenant] = await db.update(tenants)
      .set({
        slug, nome, nomeFantasia, logoUrl, corPrimaria,
        cnpj, telefone, whatsappContato, email, website,
        endereco, cidade, uf, cep,
        whatsappNumberId: whatsappNumberId || null,
        whatsappToken: whatsappToken || null,
        systemPrompt, nomeAssistente, sgpTipo, sgpApiUrl, sgpApiKey, plano, ativo,
        chamadoSetorPadrao, mensagemBoasVindas, boasVindasQuando,
        atualizadoEm: new Date(),
      })
      .where(eq(tenants.id, req.params.id))
      .returning();

    if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
    res.json(tenant);
  } catch (err) {
    if (err.code === '23505') {
      const campo = err.constraint?.includes('whatsapp') ? 'Número de WhatsApp' : 'Slug';
      return res.status(409).json({ erro: `${campo} já está em uso por outro provedor` });
    }
    console.error('[tenants] Erro ao atualizar provedor:', err);
    res.status(500).json({ erro: 'Erro ao atualizar provedor' });
  }
});

router.delete('/:id', async (req, res) => {
  await db.update(tenants)
    .set({ ativo: false, atualizadoEm: new Date() })
    .where(eq(tenants.id, req.params.id));
  // Suspender provedor derruba todos os usuarios dele, nao so quem pediu.
  invalidarSessoesDoTenant(req.params.id);
  res.json({ mensagem: 'Provedor desativado' });
});

router.delete('/:id/excluir', async (req, res) => {
  await db.delete(tenants).where(eq(tenants.id, req.params.id));
  res.json({ mensagem: 'Provedor excluído permanentemente' });
});

router.post('/:id/ativar-trial', async (req, res) => {
  const expira = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const [tenant] = await db.update(tenants)
    .set({ statusPagamento: 'trial', proximoVencimento: expira, atualizadoEm: new Date() })
    .where(eq(tenants.id, req.params.id))
    .returning({ statusPagamento: tenants.statusPagamento, proximoVencimento: tenants.proximoVencimento });
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
  res.json(tenant);
});

// Ajuste manual do vencimento. Trial e renovação só sabem somar 30 dias a
// partir de uma base; quando o combinado com o provedor é um dia fixo do mês,
// não havia como acertar a data sem esperar os ciclos caírem no dia certo.
router.patch('/:id/vencimento', async (req, res) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(req.body.data || '').trim());
  if (!m) return res.status(400).json({ erro: 'Informe a data no formato AAAA-MM-DD.' });

  const [, ano, mes, dia] = m.map(Number);
  // Meio-dia em UTC: data pura vira meia-noite UTC e, em fuso negativo, o
  // painel mostraria o dia anterior. Também evita que 31/02 passe batido —
  // o Date rola para março e a conferência abaixo pega.
  const venc = new Date(Date.UTC(ano, mes - 1, dia, 12, 0, 0));
  if (venc.getUTCMonth() !== mes - 1 || venc.getUTCDate() !== dia) {
    return res.status(400).json({ erro: 'Data inválida.' });
  }

  const [tenant] = await db.update(tenants)
    .set({ proximoVencimento: venc, atualizadoEm: new Date() })
    .where(eq(tenants.id, req.params.id))
    .returning({ statusPagamento: tenants.statusPagamento, proximoVencimento: tenants.proximoVencimento });
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
  res.json(tenant);
});

// Provedor que acerta a mensalidade por fora (boleto, transferência). Com
// 'externo' o cron de cobrança não gera PIX, não suspende, e o painel dele
// para de mostrar o aviso de PIX pendente. Volta ao PIX com /renovar.
router.post('/:id/desconectar-whatsapp', async (req, res) => {
  const [existe] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, req.params.id)).limit(1);
  if (!existe) return res.status(404).json({ erro: 'Provedor não encontrado' });
  await desconectarNumeroPrincipal(req.params.id);
  console.log(`[whatsapp] Número principal desconectado pelo superadmin (tenant ${req.params.id})`);
  res.json({ ok: true });
});

router.post('/:id/pagamento-externo', async (req, res) => {
  const [tenant] = await db.update(tenants)
    .set({ statusPagamento: 'externo', mpPaymentId: null, atualizadoEm: new Date() })
    .where(eq(tenants.id, req.params.id))
    .returning({ statusPagamento: tenants.statusPagamento, proximoVencimento: tenants.proximoVencimento });
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
  res.json(tenant);
});

router.post('/:id/renovar', async (req, res) => {
  // Estica a partir do vencimento atual, não de hoje: senão o dia da cobrança
  // anda no calendário toda vez que a renovação acontece com atraso.
  const [atual] = await db.select({ venc: tenants.proximoVencimento })
    .from(tenants).where(eq(tenants.id, req.params.id)).limit(1);
  const expira = proximoVencimento(atual?.venc);
  const [tenant] = await db.update(tenants)
    .set({ statusPagamento: 'ativo', proximoVencimento: expira, atualizadoEm: new Date() })
    .where(eq(tenants.id, req.params.id))
    .returning({ statusPagamento: tenants.statusPagamento, proximoVencimento: tenants.proximoVencimento });
  if (!tenant) return res.status(404).json({ erro: 'Provedor não encontrado' });
  res.json(tenant);
});

export default router;
