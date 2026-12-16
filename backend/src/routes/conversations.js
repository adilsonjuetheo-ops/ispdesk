import { Router } from 'express';
import { db } from '../db/index.js';
import { conversas, mensagens, clientes, tenantUsers, filiais, filialWhatsappExtra, tenants } from '../db/schema.js';
import { eq, and, desc, ne, count, isNotNull, inArray, sql as sqlRaw } from 'drizzle-orm';
import { autenticar } from '../middleware/auth.js';
import multer from 'multer';
import { enviarMensagem, uploadMidia, enviarMidia, enviarTemplate } from '../services/whatsapp.js';
import { registrarAtividade } from '../jobs/encerramentoInativo.js';
import { enviarNps } from '../services/nps.js';
import { buscarDadosCliente, criarSgp } from '../services/sgp.js';
import { sugerirResposta } from '../services/ai.js';
import { normalizarTelefoneBR } from '../services/telefone.js';
import { GRAPH } from '../config/meta.js';
import { criarRateLimit } from '../middleware/security.js';
import { audioPrecisaConverter, converterParaOggOpus, converterParaMp3 } from '../services/audio.js';
import { planoTemChamado } from '../config/planos.js';

// O player de áudio faz várias requisições Range pra descobrir a duração
// antes de tocar — sem isso, cada uma rebaixaria o arquivo inteiro da Meta
// de novo, o que é lento o bastante pra parecer que o áudio "não toca".
const CACHE_MEDIA_MS = 5 * 60 * 1000;
const CAMPOS_LISTA = {
    id: conversas.id,
    tenantId: conversas.tenantId,
    status: conversas.status,
    filialId: conversas.filialId,
    filialNome: filiais.nome,
    agenteId: conversas.agenteId,
    agenteNome: tenantUsers.nome,
    motivoHandoff: conversas.motivoHandoff,
    resumoIa: conversas.resumoIa,
    tags: conversas.tags,
    ultimaMensagem: conversas.ultimaMensagem,
    ultimaMsgEm: conversas.ultimaMsgEm,
    ultimaMsgOrigem: conversas.ultimaMsgOrigem,
    ultimaMsgNome: conversas.ultimaMsgNome,
    iniciadaEm: conversas.iniciadaEm,
    encerradaEm: conversas.encerradaEm,
    contratoStatus: conversas.contratoStatus,
    contratoEnviadoEm: conversas.contratoEnviadoEm,
    clienteId: clientes.id,
    clienteNome: clientes.nome,
    clienteWhatsapp: clientes.whatsapp,
    clienteFilial: clientes.filialNome,
    clienteStatus: clientes.statusContrato,
    clienteContratoId: clientes.contratoId,
  };

// Encerradas que acompanham cada consulta da lista: cobre o que se olha no
// dia a dia sem arrastar o histórico inteiro a cada 5 segundos.
const LIMITE_ENCERRADAS = 150;

const cacheMedia = new Map(); // mediaId -> { buffer, mimeType, expiraEm }

function pegarMediaCache(mediaId) {
  const item = cacheMedia.get(mediaId);
  if (!item) return null;
  if (item.expiraEm < Date.now()) { cacheMedia.delete(mediaId); return null; }
  return item;
}

function guardarMediaCache(mediaId, buffer, mimeType) {
  if (cacheMedia.size > 200) {
    for (const [k, v] of cacheMedia) if (v.expiraEm < Date.now()) cacheMedia.delete(k);
  }
  cacheMedia.set(mediaId, { buffer, mimeType, expiraEm: Date.now() + CACHE_MEDIA_MS });
}

// Usa o número que efetivamente recebeu a conversa (numeroRecebidoId) — NÃO
// filialId, que é só roteamento de fila pro agente (pode vir do SGP pela
// cidade do cliente, sem relação com qual número/WABA recebeu a mensagem).
// Confundir os dois faz buscar mídia e responder com o token errado sempre
// que a fila aponta pra uma filial com WhatsApp próprio mas a mensagem, na
// verdade, chegou pelo número principal do tenant.
async function resolverWConfig(tenant, conversa) {
  const numeroRecebido = conversa?.numeroRecebidoId;
  if (!numeroRecebido || numeroRecebido === tenant.whatsappNumberId) return tenant;

  const [filial] = await db.select({
    whatsappNumberId: filiais.whatsappNumberId,
    whatsappToken: filiais.whatsappToken,
  }).from(filiais).where(eq(filiais.whatsappNumberId, numeroRecebido)).limit(1);
  if (filial?.whatsappToken) {
    return { ...tenant, whatsappNumberId: filial.whatsappNumberId, whatsappToken: filial.whatsappToken };
  }

  const [extra] = await db.select({
    whatsappNumberId: filialWhatsappExtra.whatsappNumberId,
    whatsappToken: filialWhatsappExtra.whatsappToken,
  }).from(filialWhatsappExtra).where(eq(filialWhatsappExtra.whatsappNumberId, numeroRecebido)).limit(1);
  if (extra?.whatsappToken) {
    return { ...tenant, whatsappNumberId: extra.whatsappNumberId, whatsappToken: extra.whatsappToken };
  }

  return tenant;
}

const MIME_TYPES_PERMITIDOS = new Set([
  'image/jpeg', 'image/png', 'image/webp',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/webm',
]);

// Documentos, decididos pela extensão: o celular costuma mandar .kml e .csv
// sem tipo nenhum ou com um tipo que a Meta recusa. O valor é o tipo com que
// o arquivo sobe para a Meta, que só aceita PDF, texto e Office. KML, GPX e
// CSV são texto puro, então vão como texto — o cliente recebe com o nome e a
// extensão originais. Caso real: UaiFibra não conseguia repassar um .kml de
// localização.
const DOCUMENTOS_POR_EXTENSAO = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/plain',
  kml: 'text/plain',
  gpx: 'text/plain',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, arquivo, callback) => {
    if (MIME_TYPES_PERMITIDOS.has(arquivo.mimetype)) return callback(null, true);
    const ext = String(arquivo.originalname || '').split('.').pop().toLowerCase();
    const tipoDoc = DOCUMENTOS_POR_EXTENSAO[ext];
    if (tipoDoc) {
      arquivo.mimetype = tipoDoc;
      return callback(null, true);
    }
    const err = new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'arquivo');
    err.erroUsuario = `O WhatsApp não aceita este tipo de arquivo${ext && ext !== arquivo.originalname?.toLowerCase() ? ` (.${ext})` : ''}. `
      + 'Formatos aceitos: imagem, áudio, PDF, texto (TXT, CSV, KML, GPX), Word, Excel e PowerPoint.';
    callback(err);
  },
});

// Cada sugestão é uma chamada paga ao modelo — sem teto, um clique repetido
// vira custo.
const limitarSugestao = criarRateLimit({
  janelaMs: 60_000,
  limite: 20,
  prefixo: 'sugerir-resposta',
  mensagem: 'Muitas sugestões seguidas. Aguarde um momento.',
});

const limitarUpload = criarRateLimit({
  janelaMs: 60_000,
  limite: 60,
  prefixo: 'upload-midia',
  mensagem: 'Muitos uploads em pouco tempo. Aguarde antes de tentar novamente.',
});

// A filial do atendente organiza a visão (filtro na lateral), não restringe
// acesso: qualquer um da equipe abre, assume e responde qualquer conversa do
// próprio provedor.
function podeAcessarConversa(req, conversa) {
  if (req.user.role === 'superadmin') return true;
  return conversa.tenantId === req.user.tenantId;
}

// Passa a conversa para o atendente e avisa cliente e histórico. Usado tanto
// pelo botão Assumir quanto pelo envio direto, que assume sozinho.
async function assumirConversa(req, conversa) {
  await db.update(conversas)
    .set({ status: 'humano', agenteId: req.user.id })
    .where(eq(conversas.id, conversa.id));

  const textoSistema = `[Sistema] Atendente ${req.user.nome} assumiu a conversa.`;
  await db.insert(mensagens).values({ conversaId: conversa.id, origem: 'bot', conteudo: textoSistema });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1);
  const [cliente] = await db.select().from(clientes).where(eq(clientes.id, conversa.clienteId)).limit(1);
  if (tenant?.whatsappToken && cliente?.whatsapp) {
    try {
      const wConfig = await resolverWConfig(tenant, conversa);
      await enviarMensagem(wConfig, cliente.whatsapp, `Olá! Agora você está sendo atendido por ${req.user.nome}.`);
    } catch (err) {
      console.error('Erro ao notificar assume:', err.message);
    }
  }
}

const router = Router();
router.use(autenticar);

// Escritas de agentes (enviar, assumir, devolver, transferir) contam como
// atividade para a varredura de encerramento por inatividade
router.use((req, res, next) => {
  if (req.method !== 'GET') registrarAtividade();
  next();
});

// A Meta só aceita texto livre dentro de 24h desde a última mensagem DO CLIENTE.
// Fora disso é template aprovado — por isso a janela é verificada pela última
// mensagem de origem 'cliente', não pela atividade da conversa.
async function janelaAberta(conversaId) {
  if (!conversaId) return false;
  const [ultima] = await db.select({ enviadaEm: mensagens.enviadaEm })
    .from(mensagens)
    .where(and(eq(mensagens.conversaId, conversaId), eq(mensagens.origem, 'cliente')))
    .orderBy(desc(mensagens.enviadaEm))
    .limit(1);
  if (!ultima?.enviadaEm) return false;
  return Date.now() - new Date(ultima.enviadaEm).getTime() < 24 * 60 * 60 * 1000;
}

// Números pelos quais o provedor pode iniciar a conversa (principal + filiais
// com número próprio). O cliente vê o número escolhido, então a escolha importa.
router.get('/remetentes', async (req, res) => {
  const tenantId = req.user.tenantId;
  if (!tenantId) return res.json([]);

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  const lista = [];
  if (tenant?.whatsappNumberId && tenant?.whatsappToken) {
    lista.push({ id: 'principal', filialId: null, rotulo: `${tenant.nomeFantasia || tenant.nome} (principal)` });
  }
  // Só filial com número próprio: as demais enviariam pelo principal de
  // qualquer forma, e oferecê-las daria a impressão errada de escolha.
  const comNumero = await db.select({ id: filiais.id, nome: filiais.nome, cidade: filiais.cidade })
    .from(filiais)
    .where(and(
      eq(filiais.tenantId, tenantId),
      eq(filiais.ativo, true),
      isNotNull(filiais.whatsappNumberId),
      isNotNull(filiais.whatsappToken),
    ))
    .orderBy(filiais.nome);
  for (const f of comNumero) lista.push({ id: f.id, filialId: f.id, rotulo: `${f.nome} — ${f.cidade}` });

  // Uma filial pode ter mais de um número (ex: um fixo e um celular)
  const extras = await db.select({
    id: filialWhatsappExtra.id,
    filialId: filialWhatsappExtra.filialId,
    rotulo: filialWhatsappExtra.rotulo,
    numeroId: filialWhatsappExtra.whatsappNumberId,
    filialNome: filiais.nome,
  })
    .from(filialWhatsappExtra)
    .innerJoin(filiais, eq(filiais.id, filialWhatsappExtra.filialId))
    .where(eq(filiais.tenantId, tenantId));
  for (const e of extras) {
    lista.push({
      id: e.id,
      filialId: e.filialId,
      numeroId: e.numeroId,
      rotulo: `${e.filialNome} — ${e.rotulo || 'número adicional'}`,
    });
  }

  res.json(lista);
});

// Templates aprovados na Meta, para iniciar conversa fora da janela de 24h.
router.get('/templates', async (req, res) => {
  const tenantId = req.user.tenantId;
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant?.whatsappToken) return res.json([]);

  // Um provedor pode ter mais de uma WABA — a filial com número próprio tem a
  // dela. O template criado pelo número da filial não aparece na WABA do
  // tenant, então todas precisam ser consultadas.
  const fontes = [];
  if (tenant.wabaId) fontes.push({ waba: tenant.wabaId, token: tenant.whatsappToken });
  const comWaba = await db.select({ wabaId: filiais.wabaId, token: filiais.whatsappToken })
    .from(filiais)
    .where(and(eq(filiais.tenantId, tenantId), eq(filiais.ativo, true), isNotNull(filiais.wabaId)));
  for (const f of comWaba) fontes.push({ waba: f.wabaId, token: f.token || tenant.whatsappToken });

  const vistas = new Set();
  const aprovados = [];
  const falhas = [];

  for (const f of fontes) {
    if (!f.waba || vistas.has(f.waba)) continue;
    vistas.add(f.waba);
    try {
      const r = await fetch(
        `${GRAPH}/${f.waba}/message_templates` +
        `?fields=name,status,category,language,components&limit=50&access_token=${f.token}`
      );
      const d = await r.json();
      if (d.error) throw new Error(d.error.message);
      for (const t of d.data || []) {
        if (t.status !== 'APPROVED') continue;
        if (aprovados.some(a => a.name === t.name && a.language === t.language)) continue;
        aprovados.push({
          name: t.name,
          language: t.language,
          category: t.category,
          // Quantos {{n}} o corpo espera — o atendente preenche cada um
          variaveis: (t.components || [])
            .filter(c => c.type === 'BODY')
            .reduce((n, c) => Math.max(n, (String(c.text || '').match(/\{\{\d+\}\}/g) || []).length), 0),
          texto: (t.components || []).find(c => c.type === 'BODY')?.text || '',
          // A Meta guarda as amostras enviadas na aprovação; servem de dica
          // do que cada variável espera.
          exemplos: (t.components || []).find(c => c.type === 'BODY')?.example?.body_text?.[0] || [],
        });
      }
    } catch (err) {
      console.error(`[templates] Falha na WABA ${f.waba}:`, err.message);
      falhas.push(err.message);
    }
  }

  // Só devolve erro quando nada pôde ser lido: uma WABA fora do ar não pode
  // esconder os templates das outras.
  if (!aprovados.length && falhas.length) {
    return res.status(502).json({ erro: `Não foi possível listar os templates: ${falhas[0]}` });
  }
  res.json(aprovados);
});

// Inicia conversa com um número digitado pelo atendente.
router.post('/iniciar', async (req, res) => {
  const { telefone, texto, template, idioma, parametros, filialId, numeroId } = req.body;
  const tenantId = req.user.tenantId;
  if (!tenantId) return res.status(403).json({ erro: 'Sem provedor' });

  const numero = normalizarTelefoneBR(telefone);
  if (!numero) return res.status(400).json({ erro: 'Telefone inválido. Informe DDD + número.' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant?.whatsappToken) return res.status(400).json({ erro: 'WhatsApp não conectado' });

  // Número de origem: o adicional escolhido, senão o da filial, senão o
  // principal do provedor.
  let wConfig = tenant;
  if (numeroId) {
    const [e] = await db.select({
      whatsappNumberId: filialWhatsappExtra.whatsappNumberId,
      whatsappToken: filialWhatsappExtra.whatsappToken,
    })
      .from(filialWhatsappExtra)
      .innerJoin(filiais, eq(filiais.id, filialWhatsappExtra.filialId))
      .where(and(eq(filialWhatsappExtra.whatsappNumberId, numeroId), eq(filiais.tenantId, tenantId)))
      .limit(1);
    if (e?.whatsappToken) {
      wConfig = { ...tenant, whatsappNumberId: e.whatsappNumberId, whatsappToken: e.whatsappToken };
    }
  }
  if (wConfig === tenant && filialId) {
    const [f] = await db.select().from(filiais)
      .where(and(eq(filiais.id, filialId), eq(filiais.tenantId, tenantId))).limit(1);
    if (f?.whatsappToken && f?.whatsappNumberId) {
      wConfig = { ...tenant, whatsappNumberId: f.whatsappNumberId, whatsappToken: f.whatsappToken };
    }
  }

  // Reaproveita cliente e conversa em aberto, para não duplicar o histórico
  let [cliente] = await db.select().from(clientes)
    .where(and(eq(clientes.tenantId, tenantId), eq(clientes.whatsapp, numero))).limit(1);
  if (!cliente) {
    // Sem isto a conversa nasceria só com o número na tela. O mesmo
    // enriquecimento que o webhook faz quando o cliente escreve primeiro.
    let dados = null;
    try {
      dados = await buscarDadosCliente(tenant, numero);
    } catch (err) {
      console.error('[iniciar] Falha ao consultar o SGP:', err.message);
    }
    [cliente] = await db.insert(clientes)
      .values({
        tenantId,
        whatsapp: numero,
        nome: dados?.nome || null,
        contratoId: dados?.contratoId || null,
        statusContrato: dados?.statusContrato || null,
        filialNome: dados?.filialNome || null,
        ultimoContato: new Date(),
      })
      .returning();
  }

  let [conversa] = await db.select().from(conversas)
    .where(and(eq(conversas.clienteId, cliente.id), ne(conversas.status, 'encerrada')))
    .orderBy(desc(conversas.ultimaMsgEm))
    .limit(1);

  const aberta = conversa ? await janelaAberta(conversa.id) : false;
  if (!aberta && !template) {
    // Devolve o que já sabemos do cliente para a tela preencher as variáveis
    // do template sem o atendente ter que procurar.
    return res.status(409).json({
      erro: 'Fora da janela de 24h — só é possível iniciar com um template aprovado.',
      precisaTemplate: true,
      cliente: {
        nome: cliente.nome || null,
        contratoId: cliente.contratoId || null,
      },
    });
  }
  if (aberta && !texto?.trim()) {
    return res.status(400).json({ erro: 'Escreva a mensagem' });
  }

  // Envia antes de gravar: se a Meta recusar, nada fica pela metade
  let wamid = null;
  const registro = aberta ? texto.trim() : `[Template] ${template}`;
  try {
    const resp = aberta
      ? await enviarMensagem(wConfig, numero, texto.trim())
      : await enviarTemplate(wConfig, numero, template, idioma || 'pt_BR', parametros || []);
    wamid = resp?.messages?.[0]?.id || null;
  } catch (err) {
    console.error('[iniciar] Falha no envio:', err.message);
    return res.status(502).json({ erro: `WhatsApp recusou o envio: ${err.message}` });
  }

  if (!conversa) {
    [conversa] = await db.insert(conversas).values({
      tenantId,
      clienteId: cliente.id,
      filialId: filialId || null,
      status: 'humano',
      agenteId: req.user.id,
      // Fixa o número de saída: sem isso a resposta seguinte sairia pelo
      // principal e o cliente veria dois números diferentes.
      numeroRecebidoId: wConfig.whatsappNumberId || null,
      iniciadaEm: new Date(),
    }).returning();
  } else if (conversa.status !== 'humano') {
    await db.update(conversas)
      .set({ status: 'humano', agenteId: req.user.id })
      .where(eq(conversas.id, conversa.id));
  }

  await db.insert(mensagens).values({
    conversaId: conversa.id,
    origem: 'agente',
    conteudo: registro,
    wamid,
    status: 'enviada',
    agenteNome: req.user.nome,
  });

  await db.update(conversas).set({
    ultimaMensagem: registro.slice(0, 200),
    ultimaMsgEm: new Date(),
    ultimaMsgOrigem: 'agente',
    ultimaMsgNome: req.user.nome,
  }).where(eq(conversas.id, conversa.id));

  await db.update(clientes).set({ ultimoContato: new Date() }).where(eq(clientes.id, cliente.id));

  res.json({ conversaId: conversa.id, janelaAberta: aberta });
});

// Colegas para o seletor de transferência. A rota de equipe é apenasAdmin, então
// sem isto o atendente abria o modal e via a lista vazia.
router.get('/agentes', async (req, res) => {
  const tenantId = req.user.tenantId;
  if (!tenantId) return res.json([]);

  const rows = await db.select({
    id: tenantUsers.id,
    nome: tenantUsers.nome,
    role: tenantUsers.role,
    filialNome: filiais.nome,
    fotoVersao: tenantUsers.fotoVersao,
  })
    .from(tenantUsers)
    .leftJoin(filiais, eq(tenantUsers.filialId, filiais.id))
    .where(and(eq(tenantUsers.tenantId, tenantId), eq(tenantUsers.ativo, true)))
    .orderBy(tenantUsers.nome);

  res.json(rows);
});

router.get('/counts', async (req, res) => {
  const tenantId = req.user.tenantId;
  if (!tenantId) return res.json({ todos: 0, mine: 0, fila: 0, porFilial: {} });
  const escopo = [eq(conversas.tenantId, tenantId), ne(conversas.status, 'encerrada')];

  // Eram quatro consultas para responder um contador que cada atendente pede
  // de 15 em 15 segundos. Uma só, agregando por filial e somando os totais
  // aqui, entrega o mesmo resultado — o banco varre a tabela uma vez em vez
  // de quatro.
  const linhas = await db.select({
    filialId: conversas.filialId,
    total: count(),
    mine: sqlRaw`count(*) filter (where ${conversas.agenteId} = ${req.user.id} and ${conversas.status} = 'humano')`,
    fila: sqlRaw`count(*) filter (where ${conversas.status} in ('aguardando', 'aguardando_filial'))`,
  })
    .from(conversas)
    .where(and(...escopo))
    .groupBy(conversas.filialId);

  const porFilial = {};
  let todos = 0, mine = 0, fila = 0;
  for (const r of linhas) {
    const total = Number(r.total);
    todos += total;
    mine += Number(r.mine);
    fila += Number(r.fila);
    if (r.filialId) porFilial[r.filialId] = total;
  }

  res.json({ todos, mine, fila, porFilial });
});

router.get('/', async (req, res) => {
  const { status } = req.query;
  const conditions = [];

  if (req.user.role !== 'superadmin') {
    conditions.push(eq(conversas.tenantId, req.user.tenantId));
  }
  if (status) {
    conditions.push(eq(conversas.status, status));
  }
  if (req.query.mine === 'true' && req.user.id) {
    conditions.push(eq(conversas.agenteId, req.user.id));
  }

  // escopo=abertas | encerradas permite à tela buscar cada parte no seu ritmo:
  // as abertas mudam o tempo todo, as encerradas quase nunca, e vinham as 150
  // junto em toda consulta de 5 segundos. Sem escopo, vêm as duas, como antes.
  const escopo = req.query.escopo;
  const querAbertas = escopo !== 'encerradas';
  const querEncerradas = escopo !== 'abertas';

  const rows = !querAbertas ? [] : await db.select(CAMPOS_LISTA)
  .from(conversas)
  .innerJoin(clientes, eq(conversas.clienteId, clientes.id))
  .leftJoin(filiais, eq(conversas.filialId, filiais.id))
  .leftJoin(tenantUsers, eq(conversas.agenteId, tenantUsers.id))
  .where(and(ne(conversas.status, 'encerrada'), ...conditions))
  // Mais recente no topo: ordenar por iniciadaEm mandava conversa antiga com
  // mensagem nova para o fim da lista. Cai para iniciadaEm quando ainda não há
  // mensagem registrada.
  .orderBy(sqlRaw`coalesce(${conversas.ultimaMsgEm}, ${conversas.iniciadaEm}) desc`);

  // As encerradas passam a vir limitadas. Esta rota é consultada de 5 em 5
  // segundos por cada atendente com o painel aberto, e devolvia todas as
  // conversas do provedor desde sempre: na Microdata eram 674 linhas e 548 KB
  // por consulta, das quais 619 já encerradas — que nenhuma tela mostra ao
  // vivo. Com seis atendentes, 2,3 GB por hora de histórico repetido.
  //
  // A aba Histórico lê desta mesma resposta, então elas não podem sumir; só
  // deixam de vir todas. Relatório de período é outra tela.
  const encerradas = !querEncerradas ? [] : await db.select(CAMPOS_LISTA)
    .from(conversas)
    .innerJoin(clientes, eq(conversas.clienteId, clientes.id))
    .leftJoin(filiais, eq(conversas.filialId, filiais.id))
    .leftJoin(tenantUsers, eq(conversas.agenteId, tenantUsers.id))
    .where(and(eq(conversas.status, 'encerrada'), ...conditions))
    .orderBy(sqlRaw`coalesce(${conversas.ultimaMsgEm}, ${conversas.iniciadaEm}) desc`)
    .limit(LIMITE_ENCERRADAS);

  res.json([...rows, ...encerradas]);
});

// Conversa única — usado por deep links de outras telas (Lembretes, Contratos)
// que abrem uma conversa específica que pode nem estar na lista principal
// (ex.: encerrada há mais tempo que o limite trazido por GET /).
// Chamados abertos no sistema do provedor, para acompanhar sem entrar no IXC.
// Precisa vir antes de '/:id' — nada aqui é id de conversa.
router.get('/chamados', async (req, res) => {
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, req.user.tenantId)).limit(1);
  const sgp = criarSgp(tenant);
  if (!sgp || typeof sgp.listarChamados !== 'function') {
    return res.json({ suportado: false, chamados: [] });
  }

  try {
    res.json({ suportado: true, chamados: await sgp.listarChamados() });
  } catch (err) {
    console.error('[chamados] Falha ao listar:', err.message);
    res.status(502).json({ erro: 'Não foi possível consultar os chamados no sistema do provedor.' });
  }
});

router.get('/:id', async (req, res) => {
  const { id } = req.params;
  const rows = await db.select(CAMPOS_LISTA)
    .from(conversas)
    .innerJoin(clientes, eq(conversas.clienteId, clientes.id))
    .leftJoin(filiais, eq(conversas.filialId, filiais.id))
    .leftJoin(tenantUsers, eq(conversas.agenteId, tenantUsers.id))
    .where(eq(conversas.id, id))
    .limit(1);

  const conversa = rows[0];
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });
  if (!podeAcessarConversa(req, conversa)) return res.status(403).json({ erro: 'Acesso negado' });

  res.json(conversa);
});

router.get('/:id/messages', async (req, res) => {
  const { id } = req.params;
  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });

  if (!podeAcessarConversa(req, conversa)) {
    return res.status(403).json({ erro: 'Acesso negado' });
  }

  // Modo incremental. A tela consulta a conversa aberta de 5 em 5 segundos e
  // recebia o histórico inteiro toda vez — 80 mensagens a cada ciclo, por
  // atendente, quase sempre sem nada novo. Com `depois`, vem só o que chegou
  // desde a última leva.
  const depois = req.query.depois ? new Date(String(req.query.depois)) : null;
  if (depois && !Number.isNaN(depois.getTime())) {
    // Dez segundos de sobreposição: duas gravações quase simultâneas (resposta
    // do bot e envio do atendente) podem ficar visíveis fora da ordem do
    // horário, e sem a folga a que entrou "atrasada" nunca seria buscada. A
    // tela descarta o que já tem pelo id.
    const desde = new Date(depois.getTime() - 10_000);
    const novas = await db.select().from(mensagens)
      .where(and(eq(mensagens.conversaId, id), sqlRaw`${mensagens.enviadaEm} > ${desde}`))
      .orderBy(mensagens.enviadaEm);

    // Os tiques de entregue/lida mudam numa mensagem já gravada, então só as
    // novas deixariam o status congelado. A tela manda os ids que ainda podem
    // mudar (enviadas e não lidas) e recebe o status atual de cada um — quando
    // vira "lida", ela para de perguntar.
    const acompanhar = String(req.query.acompanhar || '')
      .split(',')
      .filter(x => /^[0-9a-f-]{36}$/i.test(x))
      .slice(0, 100);
    const status = acompanhar.length
      ? await db.select({ id: mensagens.id, status: mensagens.status, erro: mensagens.erro })
        .from(mensagens)
        .where(and(eq(mensagens.conversaId, id), inArray(mensagens.id, acompanhar)))
      : [];

    return res.json({ novas, status });
  }

  const msgs = await db.select().from(mensagens)
    .where(eq(mensagens.conversaId, id))
    .orderBy(mensagens.enviadaEm);

  res.json(msgs);
});

router.post('/:id/assume', async (req, res) => {
  const { id } = req.params;
  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });

  if (!podeAcessarConversa(req, conversa)) {
    return res.status(403).json({ erro: 'Acesso negado' });
  }

  await assumirConversa(req, conversa);

  res.json({ mensagem: 'Conversa assumida' });
});

router.post('/:id/release', async (req, res) => {
  const { id } = req.params;
  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });

  if (!podeAcessarConversa(req, conversa)) {
    return res.status(403).json({ erro: 'Acesso negado' });
  }

  await db.update(conversas)
    .set({ status: 'bot', agenteId: null })
    .where(eq(conversas.id, id));

  await db.insert(mensagens).values({
    conversaId: id,
    origem: 'bot',
    conteudo: '[Sistema] Conversa devolvida para o assistente.',
  });

  res.json({ mensagem: 'Devolvida ao bot' });
});

router.post('/:id/close', async (req, res) => {
  const { id } = req.params;
  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });

  if (!podeAcessarConversa(req, conversa)) {
    return res.status(403).json({ erro: 'Acesso negado' });
  }

  await db.update(conversas)
    .set({ status: 'encerrada', encerradaEm: new Date() })
    .where(eq(conversas.id, id));

  // Dispara NPS apenas quando um agente humano participou da conversa
  if (conversa.agenteId) {
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1);
    const [cliente] = await db.select().from(clientes).where(eq(clientes.id, conversa.clienteId)).limit(1);
    if (tenant && cliente) {
      enviarNps(tenant, conversa, cliente.id, cliente.whatsapp).catch(err =>
        console.error('[NPS] Erro:', err.message)
      );
    }
  }

  res.json({ mensagem: 'Conversa encerrada' });
});

// Wamid da mensagem citada, confirmado contra ESTA conversa. O valor chega do
// navegador, então não dá para repassá-lo à Meta como veio: um wamid de outra
// conversa citaria no celular do cliente uma mensagem que não é dele. Devolve
// null quando não serve, e o envio segue sem citação em vez de falhar — perder
// a citação é menos ruim do que o atendente perder a resposta inteira.
async function wamidCitavel(conversaId, valor) {
  if (!valor || typeof valor !== 'string') return null;
  const [alvo] = await db.select({ wamid: mensagens.wamid }).from(mensagens)
    .where(and(eq(mensagens.conversaId, conversaId), eq(mensagens.wamid, valor)))
    .limit(1);
  return alvo?.wamid || null;
}

router.post('/:id/send', async (req, res) => {
  const { id } = req.params;
  const { texto } = req.body;
  if (!texto?.trim()) return res.status(400).json({ erro: 'Texto obrigatório' });

  let [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });

  if (!podeAcessarConversa(req, conversa)) {
    return res.status(403).json({ erro: 'Acesso negado' });
  }

  // A rota de iniciar conversa já checava a janela de 24h; esta, de responder,
  // não checava — e era a mais usada. O atendente digitava, a Meta aceitava com
  // 200 e só depois recusava por webhook. Na UaiFibra a atendente mandou "Boa
  // tarde!" duas vezes sem ninguém receber, porque nada a avisou na primeira.
  if (!await janelaAberta(conversa.id)) {
    return res.status(409).json({
      erro: 'Faz mais de 24h que o cliente não escreve. Para falar com ele agora, use um modelo aprovado.',
      janelaFechada: true,
    });
  }

  // Responder já é assumir: o atendente não precisa clicar em Assumir antes —
  // vale também pra conversa encerrada, que reabre ao ser respondida.
  if (conversa.status !== 'humano') {
    await assumirConversa(req, conversa);
    conversa = { ...conversa, status: 'humano', agenteId: req.user.id };
  }

  // Tenant e cliente não dependem um do outro. Em série eram duas idas ao banco
  // somadas antes de sequer chamar o WhatsApp.
  const [[tenant], [cliente]] = await Promise.all([
    db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1),
    db.select().from(clientes).where(eq(clientes.id, conversa.clienteId)).limit(1),
  ]);
  const wConfig = await resolverWConfig(tenant, conversa);

  const citado = await wamidCitavel(id, req.body.respondeA);

  // A Meta recusa citar mensagem muito antiga, ou apagada no celular do
  // cliente — e recusa o envio inteiro junto. Perder a resposta por causa do
  // enfeite é o pior desfecho, então reenvia sem citar. Grava sem a citação
  // também: mostrar no painel um trecho citado que o cliente não recebeu é a
  // tela afirmando o que não aconteceu.
  let sentWamid = null;
  let citadoEnviado = citado;
  try {
    const apiRes = await enviarMensagem(wConfig, cliente.whatsapp, texto, { respondeA: citado });
    sentWamid = apiRes?.messages?.[0]?.id || null;
  } catch (err) {
    if (!citado) {
      console.error('Erro enviarMensagem:', err.message);
      return res.status(502).json({ erro: err.message });
    }
    console.warn('[send] Meta recusou a citação, reenviando sem ela:', err.message);
    citadoEnviado = null;
    try {
      const apiRes = await enviarMensagem(wConfig, cliente.whatsapp, texto);
      sentWamid = apiRes?.messages?.[0]?.id || null;
    } catch (err2) {
      console.error('Erro enviarMensagem:', err2.message);
      return res.status(502).json({ erro: err2.message });
    }
  }

  // A gravação da mensagem e a atualização do resumo da conversa também são
  // independentes — só a primeira precisa voltar na resposta.
  const [[msg]] = await Promise.all([
    db.insert(mensagens).values({
      conversaId: id,
      origem: 'agente',
      conteudo: texto,
      wamid: sentWamid,
      status: 'enviada',
      agenteNome: req.user.nome,
      respondeA: citadoEnviado,
    }).returning(),
    db.update(conversas).set({
      ultimaMensagem: texto.slice(0, 200),
      ultimaMsgEm: new Date(),
      ultimaMsgOrigem: 'agente',
      ultimaMsgNome: req.user.nome,
    }).where(eq(conversas.id, id)),
  ]);

  res.json(msg);
});

router.post('/:id/send-media', limitarUpload, upload.single('arquivo'), async (req, res) => {
  const { id } = req.params;
  const arquivo = req.file;
  if (!arquivo) return res.status(400).json({ erro: 'Arquivo obrigatório' });

  let [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });
  if (!podeAcessarConversa(req, conversa))
    return res.status(403).json({ erro: 'Acesso negado' });

  // Mesma regra do texto: fora da janela a Meta recusa, e um PDF de boleto que
  // não chega é pior do que um "boa tarde" que não chega.
  if (!await janelaAberta(conversa.id)) {
    return res.status(409).json({
      erro: 'Faz mais de 24h que o cliente não escreve. Para enviar arquivo agora, ele precisa escrever primeiro.',
      janelaFechada: true,
    });
  }

  // Enviar arquivo também assume a conversa — vale também pra encerrada, que reabre.
  if (conversa.status !== 'humano') {
    await assumirConversa(req, conversa);
    conversa = { ...conversa, status: 'humano', agenteId: req.user.id };
  }

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1);
  const [cliente] = await db.select().from(clientes).where(eq(clientes.id, conversa.clienteId)).limit(1);
  const wConfig = await resolverWConfig(tenant, conversa);

  const tipo = arquivo.mimetype.startsWith('image/')
    ? 'image'
    : arquivo.mimetype.startsWith('audio/')
      ? 'audio'
      : 'document';

  // O navegador grava no container que suportar — o Chrome só faz WebM, que o
  // WhatsApp não reproduz. Antes o mime era forçado para Ogg sem converter o
  // conteúdo: a Meta aceita sem conferir o container e o áudio chegava mudo no
  // celular do cliente, com o atendente vendo "enviado".
  let corpo = arquivo.buffer;
  let mimeType = arquivo.mimetype;
  if (tipo === 'audio') {
    if (audioPrecisaConverter(arquivo.mimetype)) {
      try {
        corpo = await converterParaOggOpus(arquivo.buffer);
        mimeType = 'audio/ogg; codecs=opus';
      } catch (err) {
        console.error('[Áudio] Falha ao converter para Ogg/Opus:', err.message);
        return res.status(502).json({ erro: 'Não foi possível converter o áudio gravado. Tente novamente.' });
      }
    } else if (mimeType.split(';')[0].trim() === 'audio/ogg') {
      mimeType = 'audio/ogg; codecs=opus';
    }
  }

  // O campo de resposta vem no FormData, como texto. Vale a mesma conferência
  // do envio de texto: o wamid tem que ser de uma mensagem desta conversa.
  const citado = await wamidCitavel(id, req.body?.respondeA);

  const { id: mediaId } = await uploadMidia(wConfig, corpo, mimeType, arquivo.originalname);
  // Mesma rede de segurança do texto: citação recusada não pode fazer o
  // comprovante ou o boleto deixar de sair.
  let citadoEnviado = citado;
  let mediaApiRes;
  try {
    mediaApiRes = await enviarMidia(wConfig, cliente.whatsapp, mediaId, tipo, arquivo.originalname, { respondeA: citado });
  } catch (err) {
    if (!citado) throw err;
    console.warn('[send-media] Meta recusou a citação, reenviando sem ela:', err.message);
    citadoEnviado = null;
    mediaApiRes = await enviarMidia(wConfig, cliente.whatsapp, mediaId, tipo, arquivo.originalname);
  }
  const mediaWamid = mediaApiRes?.messages?.[0]?.id || null;

  const prefixo = tipo === 'image' ? '[Imagem]' : tipo === 'audio' ? '[Áudio]' : '[Arquivo]';
  const conteudo = `${prefixo} ${arquivo.originalname}`;
  const [msg] = await db.insert(mensagens).values({
    conversaId: id,
    origem: 'agente',
    conteudo,
    midiaUrl: (tipo === 'image' || tipo === 'audio') ? mediaId : null,
    wamid: mediaWamid,
    status: 'enviada',
    agenteNome: req.user.nome,
    respondeA: citadoEnviado,
  }).returning();

  await db.update(conversas).set({
    ultimaMensagem: tipo === 'image' ? '📷 Imagem' : tipo === 'audio' ? '🎤 Áudio' : '📎 Arquivo',
    ultimaMsgEm: new Date(),
    ultimaMsgOrigem: 'agente',
    ultimaMsgNome: req.user.nome,
  }).where(eq(conversas.id, id));

  res.json(msg);
});

// Proxy de mídia — baixa imagem/arquivo do Meta e serve ao frontend
router.get('/:id/media/:mediaId', async (req, res) => {
  const { id, mediaId } = req.params;
  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).end();
  if (!podeAcessarConversa(req, conversa))
    return res.status(403).end();

  const [midiaVinculada] = await db.select({ id: mensagens.id }).from(mensagens)
    .where(and(eq(mensagens.conversaId, id), eq(mensagens.midiaUrl, mediaId)))
    .limit(1);
  if (!midiaVinculada) return res.status(404).end();

  try {
    let cache = pegarMediaCache(mediaId);
    if (!cache) {
      const [tenant] = await db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1);
      if (!tenant?.whatsappToken) return res.status(400).end();
      const wConfig = await resolverWConfig(tenant, conversa);
      if (!wConfig?.whatsappToken) return res.status(400).end();

      const metaRes = await fetch(`${GRAPH}/${mediaId}`, {
        headers: { Authorization: `Bearer ${wConfig.whatsappToken}` },
      });
      if (!metaRes.ok) return res.status(502).end();
      const { url, mime_type } = await metaRes.json();

      const mediaRes = await fetch(url, {
        headers: { Authorization: `Bearer ${wConfig.whatsappToken}` },
      });
      if (!mediaRes.ok) return res.status(502).end();

      let buffer = Buffer.from(await mediaRes.arrayBuffer());
      let mime = mime_type || 'image/jpeg';

      // Áudio vai como MP3 para o painel. O Ogg/Opus do WhatsApp o Safari não
      // toca, e o Chrome recusou em blob dentro do PWA. Converte uma vez e o
      // cache serve as requisições seguintes.
      if (mime.startsWith('audio/')) {
        try {
          buffer = await converterParaMp3(buffer);
          mime = 'audio/mpeg';
        } catch (err) {
          console.error(`[Mídia] Falha ao converter áudio ${mediaId} para MP3:`, err.message);
        }
      }

      cache = { buffer, mimeType: mime };
      guardarMediaCache(mediaId, buffer, mime);
    }

    const { buffer, mimeType } = cache;
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'private, max-age=300');
    // Áudio do WhatsApp vem em Ogg/Opus sem duração no cabeçalho: o navegador
    // precisa de Range para descobrir o tamanho e liberar o play.
    res.setHeader('Accept-Ranges', 'bytes');

    const range = /^bytes=(\d*)-(\d*)$/.exec((req.headers.range || '').trim());
    if (range) {
      // bytes=-N pede os últimos N bytes (sem início) — usado por navegadores
      // pra ler o índice de duração no fim do arquivo Ogg antes de tocar.
      let inicio, fim;
      if (range[1] === '') {
        const sufixo = parseInt(range[2], 10);
        inicio = Math.max(buffer.length - sufixo, 0);
        fim = buffer.length - 1;
      } else {
        inicio = parseInt(range[1], 10);
        fim = range[2] ? parseInt(range[2], 10) : buffer.length - 1;
      }
      if (inicio >= buffer.length || fim >= buffer.length || inicio > fim) {
        res.setHeader('Content-Range', `bytes */${buffer.length}`);
        return res.status(416).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${inicio}-${fim}/${buffer.length}`);
      res.setHeader('Content-Length', fim - inicio + 1);
      return res.end(buffer.subarray(inicio, fim + 1));
    }

    res.setHeader('Content-Length', buffer.length);
    res.end(buffer);
  } catch {
    res.status(502).end();
  }
});

// Sugestão de resposta por IA para o atendente revisar. Nada é enviado ao
// cliente: devolve só o texto, que cai no campo de mensagem para ser editado.
router.post('/:id/sugerir', limitarSugestao, async (req, res) => {
  const { id } = req.params;
  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });
  if (!podeAcessarConversa(req, conversa)) return res.status(403).json({ erro: 'Acesso negado' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1);
  const [cliente] = await db.select().from(clientes).where(eq(clientes.id, conversa.clienteId)).limit(1);
  if (!tenant || !cliente) return res.status(404).json({ erro: 'Dados da conversa incompletos' });

  const historico = await db.select().from(mensagens)
    .where(eq(mensagens.conversaId, id))
    .orderBy(mensagens.enviadaEm);

  try {
    const sugestao = await sugerirResposta(tenant, conversa, historico, cliente.whatsapp);
    if (!sugestao) return res.status(502).json({ erro: 'A IA não retornou uma sugestão.' });
    res.json({ sugestao });
  } catch (err) {
    console.error('[sugerir] Falha:', err.message);
    res.status(502).json({ erro: err.message || 'Não foi possível gerar a sugestão.' });
  }
});

// Nota interna (só visível para a equipe, não vai para o WhatsApp)
router.post('/:id/note', async (req, res) => {
  const { id } = req.params;
  const { texto } = req.body;
  if (!texto?.trim()) return res.status(400).json({ erro: 'Texto obrigatório' });

  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });
  if (!podeAcessarConversa(req, conversa))
    return res.status(403).json({ erro: 'Acesso negado' });

  const [msg] = await db.insert(mensagens).values({
    conversaId: id,
    origem: 'nota',
    conteudo: texto,
  }).returning();

  res.json(msg);
});

// Transferir conversa para outro agente
// Chamado técnico aberto pelo atendente, sem sair do painel.
//
// Até aqui só o bot abria chamado, pela ferramenta da IA. O atendente que
// assumisse a conversa tinha que ir ao IXC, procurar o cliente de novo e
// copiar o relato na mão.
//
// Abrir chamado é recurso do Enterprise para cima — é a única ação do painel
// que escreve na base do provedor. O superadmin passa por cima porque é quem
// dá suporte aos provedores e precisa reproduzir o problema deles.
const ERRO_PLANO_CHAMADO =
  'A abertura de chamado técnico não está disponível no seu plano. '
  + 'Fale com o suporte do ISPDesk para habilitar.';

function podeAbrirChamado(req, tenant) {
  return req.user.role === 'superadmin' || planoTemChamado(tenant?.plano);
}

router.get('/:id/chamado/assuntos', async (req, res) => {
  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, req.params.id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });
  if (!podeAcessarConversa(req, conversa)) return res.status(403).json({ erro: 'Acesso negado' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1);
  // O plano é lido do tenant, não do token: quem troca de plano hoje não fica
  // com o acesso de ontem até o próximo login.
  if (!podeAbrirChamado(req, tenant)) {
    return res.json({ suportado: false, motivo: 'plano', assuntos: [] });
  }
  const sgp = criarSgp(tenant);
  if (!sgp || typeof sgp.listarAssuntosChamado !== 'function') {
    return res.json({ suportado: false, assuntos: [] });
  }

  try {
    // As filiais são opcionais: provedor que não expõe a tabela, ou que tem uma
    // só, simplesmente não ganha o campo na tela. Por isso a falha aqui não
    // derruba o formulário inteiro — sem assunto não dá para abrir chamado,
    // sem filial dá.
    const opcional = (metodo, rotulo) =>
      typeof sgp[metodo] === 'function'
        ? sgp[metodo]().catch(err => {
            console.error(`[chamado] Falha ao listar ${rotulo}:`, err.message);
            return [];
          })
        : Promise.resolve([]);

    const [assuntos, filiais, tecnicos] = await Promise.all([
      sgp.listarAssuntosChamado(),
      opcional('listarFiliaisChamado', 'filiais'),
      opcional('listarTecnicos', 'técnicos'),
    ]);
    // A cidade do cliente vem do SGP e já está no cadastro (é o que aparece
    // ao lado do nome no cabeçalho). Serve para a tela destacar os técnicos
    // que atendem a região, em vez de listar todos em ordem alfabética.
    const [cli] = await db.select({ cidade: clientes.filialNome })
      .from(clientes).where(eq(clientes.id, conversa.clienteId)).limit(1);

    res.json({ suportado: true, assuntos, filiais, tecnicos, cidadeCliente: cli?.cidade || null });
  } catch (err) {
    console.error('[chamado] Falha ao listar assuntos:', err.message);
    res.status(502).json({ erro: 'Não foi possível carregar os assuntos no sistema do provedor.' });
  }
});

router.post('/:id/chamado', async (req, res) => {
  const { idAssunto, idFilial, idTecnico, mensagem, prioridade } = req.body;
  if (!idAssunto) return res.status(400).json({ erro: 'Escolha o assunto do chamado' });
  if (!mensagem?.trim()) return res.status(400).json({ erro: 'Descreva o problema' });

  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, req.params.id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });
  if (!podeAcessarConversa(req, conversa)) return res.status(403).json({ erro: 'Acesso negado' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1);
  if (!podeAbrirChamado(req, tenant)) {
    return res.status(403).json({ erro: ERRO_PLANO_CHAMADO });
  }
  const sgp = criarSgp(tenant);
  if (!sgp || typeof sgp.abrirChamado !== 'function') {
    return res.status(400).json({ erro: 'O sistema deste provedor não permite abrir chamado por aqui.' });
  }

  const [cliente] = await db.select().from(clientes).where(eq(clientes.id, conversa.clienteId)).limit(1);

  let r;
  try {
    r = await sgp.abrirChamado({
      whatsapp: cliente?.whatsapp,
      documento: conversa.documentoValidado || null,
      idAssunto,
      idFilial: idFilial || null,
      idTecnico: idTecnico || null,
      setorPadrao: tenant?.chamadoSetorPadrao || null,
      mensagem: mensagem.trim(),
      prioridade: prioridade || 'N',
    });
  } catch (err) {
    console.error('[chamado] Falha ao abrir:', err.message);
    return res.status(502).json({ erro: `O sistema do provedor recusou: ${err.message}` });
  }
  if (r?.erro) return res.status(502).json({ erro: r.erro });

  // Fica na conversa como mensagem de sistema: assim o protocolo e quem abriu
  // ficam registrados onde a próxima pessoa vai procurar, sem ninguém anotar.
  const registro = `[Sistema] Chamado técnico aberto por ${req.user.nome} — protocolo ${r.protocolo}.`
    + (r.aviso ? ` ${r.aviso}` : '');
  await db.insert(mensagens).values({ conversaId: conversa.id, origem: 'nota', conteudo: registro });

  res.json({ protocolo: r.protocolo, aviso: r.aviso || null });
});

// Conexão do cliente: PPPoE e sinal da ONU, para o painel do atendente. Cada
// sistema de gestão entrega o que a API dele tiver (hoje: IXC); os outros
// respondem suportado:false e o painel esconde o bloco. Só leitura.
//
// A senha do PPPoE só vai para administrador: atendente vê o resto.
router.get('/:id/conexao', async (req, res) => {
  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, req.params.id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });
  if (!podeAcessarConversa(req, conversa)) return res.status(403).json({ erro: 'Acesso negado' });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1);
  const sgp = criarSgp(tenant);
  if (!sgp || typeof sgp.conexaoDoCliente !== 'function') return res.json({ suportado: false });

  const [cliente] = await db.select().from(clientes).where(eq(clientes.id, conversa.clienteId)).limit(1);
  try {
    const r = await sgp.conexaoDoCliente({
      whatsapp: cliente?.whatsapp,
      documento: conversa.documentoValidado || null,
    });
    const verSenha = req.user.role === 'admin' || req.user.role === 'superadmin';
    if (!verSenha) for (const ct of r.contratos || []) if (ct.pppoe) ct.pppoe.senha = null;
    res.json({ suportado: true, ...r, consultadoEm: new Date().toISOString() });
  } catch (err) {
    console.error('[conexao] Falha ao consultar:', err.message);
    res.status(502).json({ erro: 'Não foi possível consultar o sistema do provedor agora.' });
  }
});

router.post('/:id/transfer', async (req, res) => {
  const { id } = req.params;
  const { agenteId } = req.body;
  if (!agenteId) return res.status(400).json({ erro: 'agenteId obrigatório' });

  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });
  if (!podeAcessarConversa(req, conversa))
    return res.status(403).json({ erro: 'Acesso negado' });

  const [agente] = await db.select().from(tenantUsers).where(and(
    eq(tenantUsers.id, agenteId),
    eq(tenantUsers.tenantId, conversa.tenantId),
    eq(tenantUsers.ativo, true),
  )).limit(1);
  if (!agente) return res.status(404).json({ erro: 'Agente não encontrado' });
  if (conversa.status === 'encerrada') {
    return res.status(400).json({ erro: 'Conversa encerrada. Reabra antes de transferir.' });
  }

  // Transferir a partir da fila é atribuir direto: a conversa sai do bot e já
  // fica com o colega, sem ele precisar assumir antes.
  const eraDoBot = conversa.status !== 'humano';

  await db.update(conversas)
    .set({ status: 'humano', agenteId })
    .where(eq(conversas.id, id));

  await db.insert(mensagens).values({
    conversaId: id,
    origem: 'bot',
    conteudo: `[Sistema] Conversa transferida para ${agente.nome} por ${req.user.nome}.`,
  });

  // Só avisa o cliente quando é a primeira vez que sai do atendimento
  // automático — troca entre atendentes não interessa a ele.
  if (eraDoBot) {
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, conversa.tenantId)).limit(1);
    const [cliente] = await db.select().from(clientes).where(eq(clientes.id, conversa.clienteId)).limit(1);
    if (tenant?.whatsappToken && cliente?.whatsapp) {
      try {
        const wConfig = await resolverWConfig(tenant, conversa);
        await enviarMensagem(wConfig, cliente.whatsapp, `Olá! Agora você está sendo atendido por ${agente.nome}.`);
      } catch (err) {
        console.error('Erro ao notificar transferência:', err.message);
      }
    }
  }

  res.json({ mensagem: 'Conversa transferida' });
});

// Atualizar tags da conversa
router.patch('/:id/tags', async (req, res) => {
  const { id } = req.params;
  const { tags } = req.body;
  if (!Array.isArray(tags)) return res.status(400).json({ erro: 'tags deve ser um array' });

  const [conversa] = await db.select().from(conversas).where(eq(conversas.id, id)).limit(1);
  if (!conversa) return res.status(404).json({ erro: 'Conversa não encontrada' });
  if (!podeAcessarConversa(req, conversa))
    return res.status(403).json({ erro: 'Acesso negado' });

  await db.update(conversas).set({ tags: JSON.stringify(tags) }).where(eq(conversas.id, id));

  res.json({ tags });
});

export default router;
