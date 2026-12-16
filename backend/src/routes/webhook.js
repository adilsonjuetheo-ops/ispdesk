import { Router } from 'express';
import { db } from '../db/index.js';
import { tenants, clientes, conversas, mensagens, webhookLog, filiais, filialWhatsappExtra, incidentes, cobrancaEnvios } from '../db/schema.js';
import { eq, and, ne, lt, inArray, sql as sqlRaw } from 'drizzle-orm';
import { processarMensagem } from '../services/ai.js';
import { buscarDadosCliente } from '../services/sgp.js';
import { dividirEmBlocos } from '../services/blocosResposta.js';
import { enviarMensagem, enviarBotoes, transcreverAudioMeta, downloadMidiaBase64, baixarArquivoUrl, uploadMidia, enviarMidia } from '../services/whatsapp.js';
import { realizarHandoff } from '../services/handoff.js';
import { enviarPushParaTenant } from '../services/pushNotification.js';
import { registrarFalhaEnvio, registrarEntrega } from '../services/alertaEnvio.js';
import { registrarCobrancaMeta } from '../services/custoMeta.js';
import { motivoLegivel } from '../services/errosWhatsapp.js';
import { statusDoLembrete } from '../services/lembreteProblemas.js';
import { dentroDoHorario, proximoAtendimento } from '../services/horarios.js';
import { getLimite, getUso, incrementarUso } from '../services/limites.js';
import { registrarAtividade } from '../jobs/encerramentoInativo.js';
import { processarRespostaNps } from '../services/nps.js';
import { dispensaIa, respostaAoLembreteEncerra } from '../services/mensagemCurta.js';
import { lembreteRecenteDoCliente, montarRespostaLembrete, cobrancaEnviadaRecente } from '../services/lembreteResposta.js';
import { numeroParticular, variantesTelefoneBR } from '../services/telefone.js';
import crypto from 'crypto';

const router = Router();
let avisoAppSecretAusenteExibido = false;

// Janela após a qual uma entrega não concluída é considerada abandonada. Serve
// para separar a retentativa da Meta (que vem depois) de uma entrega duplicada
// quase simultânea. O corte é calculado no banco: recebido_em é timestamp sem
// fuso e uma Date do JS chega com offset local, que o Postgres descarta —
// a comparação erraria por horas fora de UTC.
const REPROCESSAR_APOS = sqlRaw`now() - interval '60 seconds'`;

// Marca a mensagem como "em processamento" e devolve se cabe a nós tratá-la.
// Antes o wamid era gravado antes de processar e nunca confirmado: se o
// processo caísse no meio — um deploy, por exemplo — a retentativa da Meta era
// descartada como duplicada e o cliente ficava sem resposta.
async function reservarWamid(wamid, tenantId) {
  const [novo] = await db.insert(webhookLog)
    .values({ wamid, tenantId })
    .onConflictDoNothing()
    .returning({ wamid: webhookLog.wamid });
  if (novo) return true;

  // Já existe: só reprocessa o que ficou pendente tempo suficiente. O
  // UPDATE ... RETURNING é atômico, então só uma entrega concorrente assume.
  const [retomado] = await db.update(webhookLog)
    .set({ recebidoEm: sqlRaw`now()` })
    .where(and(
      eq(webhookLog.wamid, wamid),
      eq(webhookLog.processado, false),
      lt(webhookLog.recebidoEm, REPROCESSAR_APOS),
    ))
    .returning({ wamid: webhookLog.wamid });
  return !!retomado;
}

async function confirmarWamid(wamid) {
  await db.update(webhookLog)
    .set({ processado: true })
    .where(eq(webhookLog.wamid, wamid))
    .catch(err => console.error('[Webhook] Falha ao confirmar wamid:', err.message));
}

function assinaturaMetaValida(req) {
  const appSecret = process.env.META_APP_SECRET;
  if (!appSecret) {
    if (!avisoAppSecretAusenteExibido) {
      console.warn('[Webhook] META_APP_SECRET ausente; validação de assinatura da Meta não está ativa.');
      avisoAppSecretAusenteExibido = true;
    }
    return true;
  }

  const recebida = req.get('x-hub-signature-256');
  if (!recebida?.startsWith('sha256=') || !req.rawBody) return false;

  const esperada = `sha256=${crypto
    .createHmac('sha256', appSecret)
    .update(req.rawBody)
    .digest('hex')}`;
  const recebidaBuffer = Buffer.from(recebida);
  const esperadaBuffer = Buffer.from(esperada);
  return recebidaBuffer.length === esperadaBuffer.length
    && crypto.timingSafeEqual(recebidaBuffer, esperadaBuffer);
}

// Descobre o provedor dono do número que recebeu a mensagem — primeiro pelo
// número principal, depois por número de filial (principal ou adicional — uma
// filial pode ter mais de um número).
async function resolverTenant(phoneNumberId) {
  let tenant = null;
  let filialEntrada = null;

  const [tenantDireto] = await db.select().from(tenants)
    .where(and(eq(tenants.whatsappNumberId, phoneNumberId), eq(tenants.ativo, true)))
    .limit(1);

  if (tenantDireto) {
    tenant = tenantDireto;
  } else {
    const [filialWpp] = await db.select().from(filiais)
      .where(eq(filiais.whatsappNumberId, phoneNumberId))
      .limit(1);
    if (filialWpp) {
      filialEntrada = filialWpp;
    } else {
      const [extra] = await db.select().from(filialWhatsappExtra)
        .where(eq(filialWhatsappExtra.whatsappNumberId, phoneNumberId))
        .limit(1);
      if (extra) {
        const [filialDoExtra] = await db.select().from(filiais)
          .where(eq(filiais.id, extra.filialId))
          .limit(1);
        if (filialDoExtra) {
          filialEntrada = { ...filialDoExtra, whatsappNumberId: extra.whatsappNumberId, whatsappToken: extra.whatsappToken };
        }
      }
    }
    if (filialEntrada) {
      const [tenantDaFilial] = await db.select().from(tenants)
        .where(and(eq(tenants.id, filialEntrada.tenantId), eq(tenants.ativo, true)))
        .limit(1);
      if (tenantDaFilial) tenant = tenantDaFilial;
      else filialEntrada = null;
    }
  }

  return { tenant, filialEntrada };
}

router.get('/', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.META_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.status(403).send('Forbidden');
});

router.post('/', async (req, res) => {
  if (!assinaturaMetaValida(req)) {
    return res.status(401).json({ erro: 'Assinatura de webhook inválida' });
  }
  res.sendStatus(200);

  try {
    const body = req.body;
    if (body.object !== 'whatsapp_business_account') return;

    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value;
        const phoneNumberId = value?.metadata?.phone_number_id;

        // Modo coexistência: o número atende no app do celular e na Cloud API ao
        // mesmo tempo, e a Meta espelha por aqui o que o atendente manda pelo
        // aparelho. Sem este ramo, a resposta dada no celular não chegava ao
        // painel e o bot respondia por cima dela.
        if (change.field === 'smb_message_echoes') {
          const ecos = value?.message_echoes;
          if (!ecos?.length) continue;
          const { tenant, filialEntrada } = await resolverTenant(phoneNumberId);
          if (!tenant) continue;
          for (const eco of ecos) {
            try {
              await processarEcho(tenant, filialEntrada, eco);
            } catch (err) {
              console.error('[Webhook] Erro ao processar mensagem enviada pelo celular:', err.message);
            }
          }
          continue;
        }

        // A coexistência também manda `history` (as conversas que já existiam no
        // aparelho) e `smb_app_state_sync` (a agenda de contatos). Nenhum dos
        // dois entra no painel hoje — ignorar é decisão, não esquecimento.
        if (change.field === 'history' || change.field === 'smb_app_state_sync') continue;

        if (change.field !== 'messages') continue;

        // Processa atualizações de status (entregue / lida / falhou)
        for (const s of value.statuses || []) {
          // O que a Meta cobrou por esta mensagem. Fica antes dos ramos por
          // status de propósito: o `pricing` não vem só no 'delivered', e o
          // painel precisa do que ela contou, não do que a gente contou.
          registrarCobrancaMeta(phoneNumberId, s)
            .catch(err => console.error('[custoMeta] Falha ao registrar cobrança:', err.message));

          // Lembrete de fatura: falha entra na lista de números a corrigir,
          // entrega tira dela. Não bloqueia o resto do processamento.
          statusDoLembrete(s.id, s.status, s.status === 'failed'
            ? motivoLegivel((s.errors || [])[0]?.code, (s.errors || [])[0]?.title || (s.errors || [])[0]?.message)
            : null).catch(() => {});

          if (s.status === 'delivered') {
            await db.update(mensagens).set({ status: 'entregue', erro: null }).where(eq(mensagens.wamid, s.id)).catch(() => {});
            registrarEntrega(phoneNumberId).catch(() => {});
          } else if (s.status === 'read') {
            await db.update(mensagens).set({ status: 'lida', erro: null }).where(eq(mensagens.wamid, s.id)).catch(() => {});
          } else if (s.status === 'failed') {
            // O caso que mais engana: a Meta responde 200 no envio e só depois
            // avisa aqui que não entregou. Sem isto o balão ficava com o visto
            // de enviado para sempre, e ninguém descobria que o cliente não
            // recebeu — foi o que aconteceu com a saudação do Mataverde.
            const falha = (s.errors || [])[0];
            const motivo = motivoLegivel(falha?.code, falha?.title || falha?.message);
            await db.update(mensagens).set({ status: 'falhou', erro: motivo })
              .where(eq(mensagens.wamid, s.id)).catch(() => {});
            registrarFalhaEnvio(phoneNumberId, motivo).catch(() => {});
          }

          // A fatura do ISPDesk sai pelo WhatsApp do próprio provedor, e a Meta
          // aceita (200) mesmo quando vai falhar: fora da janela de 24h ela
          // responde ok e só depois manda 'failed' por aqui. Sem ler este
          // status, o painel dava a fatura como enviada e ela nunca chegava.
          if (s.status === 'failed' || s.status === 'delivered') {
            const erroMeta = (s.errors || [])[0];
            await db.update(cobrancaEnvios)
              .set(s.status === 'failed'
                ? { sucesso: false, erro: erroMeta
                    ? `a Meta não entregou (${erroMeta.code}): ${erroMeta.title || erroMeta.message || ''}`.trim()
                    : 'a Meta não conseguiu entregar' }
                : { sucesso: true, erro: null })
              .where(eq(cobrancaEnvios.wamid, s.id))
              .catch(() => {});
          }
        }

        const msgs = value.messages;
        if (!msgs?.length) continue;

        const { tenant, filialEntrada } = await resolverTenant(phoneNumberId);
        if (!tenant) continue;

        // Config efetiva de envio — usa token/número da filial se ela tiver o próprio
        const wConfig = (filialEntrada?.whatsappToken && filialEntrada?.whatsappNumberId)
          ? { ...tenant, whatsappNumberId: filialEntrada.whatsappNumberId, whatsappToken: filialEntrada.whatsappToken }
          : tenant;

        // Mapa wa_id -> nome do perfil WhatsApp do remetente
        const contatosWa = {};
        for (const c of value.contacts || []) {
          if (c.wa_id && c.profile?.name) contatosWa[c.wa_id] = c.profile.name;
        }

        for (const msg of msgs) {
          const wamid = msg.id;
          const remetente = msg.from;
          const nomeWa = contatosWa[remetente] || null;
          // Cliente respondeu citando uma mensagem nossa (o "responder" do app
          // dele). A Meta manda so o wamid do que foi citado; o painel resolve
          // o resto procurando esse wamid na conversa.
          const citado = msg.context?.id || null;

          // Número que o dono marcou como particular: para o ISPDesk ele não
          // existe. A saída é aqui, antes de transcrever áudio e de baixar
          // mídia (as duas coisas custam dinheiro) e antes de gravar qualquer
          // coisa — inclusive antes do aviso de ligação, senão a mãe dele liga
          // e ouve que o número é automatizado.
          if (numeroParticular(tenant.numerosIgnorados, remetente)) {
            console.log(`[Particular] ${tenant.slug}: ignorada mensagem de ${remetente}`);
            continue;
          }

          // Ligações: avisa e ignora
          if (msg.type === 'call') {
            try { await enviarMensagem(wConfig, remetente, 'Este *whatsapp* é automatizado, não permite ligações por aqui.\n\nMande um *áudio* ou *mensagem* dizendo o que deseja.'); } catch {}
            continue;
          }

          let texto = null;
          let isAudio = false;

          if (msg.type === 'text') {
            texto = msg.text?.body;
            if (!texto) continue;
          } else if (msg.type === 'audio') {
            const mediaId = msg.audio?.id;
            if (!mediaId) continue;
            try {
              texto = await transcreverAudioMeta(wConfig, mediaId);
              if (!texto) continue;
              isAudio = true;
              if (!await reservarWamid(wamid, tenant.id)) continue;
              await processarWebhookMsg(tenant, remetente, texto, wamid, true, mediaId, nomeWa, filialEntrada, null, citado);
              await confirmarWamid(wamid);
              continue;
            } catch (err) {
              console.error('[Webhook] Erro ao transcrever áudio:', err.message);
              try { await enviarMensagem(wConfig, remetente, 'Recebi seu áudio, mas não consegui processá-lo. Por favor, tente enviar uma mensagem de texto.'); } catch {}
              continue;
            }
          } else if (msg.type === 'image') {
            const mediaId = msg.image?.id;
            if (!mediaId) continue;
            const caption = msg.image?.caption ? ` — "${msg.image.caption}"` : '';
            texto = `[Imagem]${caption}`;
            let midiaData = null;
            try { midiaData = await downloadMidiaBase64(wConfig, mediaId); } catch (err) {
              console.error('[Webhook] Erro ao baixar imagem:', err.message);
            }
            if (!await reservarWamid(wamid, tenant.id)) continue;
            await processarWebhookMsg(tenant, remetente, texto, wamid, false, mediaId, nomeWa, filialEntrada, midiaData, citado);
            await confirmarWamid(wamid);
            continue;
          } else if (msg.type === 'document') {
            const mediaId = msg.document?.id;
            if (!mediaId) continue;
            const nomeArquivo = msg.document?.filename || 'documento';
            texto = `[Documento] ${nomeArquivo}`;
            let midiaData = null;
            const mimeDoc = msg.document?.mime_type || '';
            if (mimeDoc === 'application/pdf') {
              try { midiaData = await downloadMidiaBase64(wConfig, mediaId); } catch (err) {
                console.error('[Webhook] Erro ao baixar PDF:', err.message);
              }
            }
            if (!await reservarWamid(wamid, tenant.id)) continue;
            await processarWebhookMsg(tenant, remetente, texto, wamid, false, mediaId, nomeWa, filialEntrada, midiaData, citado);
            await confirmarWamid(wamid);
            continue;
          } else if (msg.type === 'video') {
            const mediaId = msg.video?.id;
            if (!mediaId) continue;
            const caption = msg.video?.caption ? ` — "${msg.video.caption}"` : '';
            texto = `[Vídeo]${caption}`;
            if (!await reservarWamid(wamid, tenant.id)) continue;
            await processarWebhookMsg(tenant, remetente, texto, wamid, false, mediaId, nomeWa, filialEntrada, null, citado);
            await confirmarWamid(wamid);
            continue;
          } else if (msg.type === 'interactive') {
            // Toque em botão de resposta rápida. Sem tratar aqui, o cliente
            // tocava e o bot ficava mudo — pior que não ter botão, porque quem
            // tocou conclui que o sistema travou.
            //
            // Vira texto normal: o título do botão é o que o cliente vê, então é
            // o que ele diria se tivesse digitado. A IA segue a conversa sem
            // precisar conhecer botão nenhum.
            texto = msg.interactive?.button_reply?.title
              || msg.interactive?.list_reply?.title
              || null;
            if (!texto) continue;
          } else if (msg.type === 'button') {
            // Toque em botão de RESPOSTA RÁPIDA DE TEMPLATE.
            //
            // É um tipo diferente do 'interactive' acima: aquele é o botão
            // mandado dentro da janela de 24h, este é o botão que vem no
            // template. A Meta manda `button.text` (o que está escrito no
            // botão) e `button.payload` (o que foi cadastrado no template).
            //
            // Faltava aqui, e caía no `else` abaixo: o cliente tocava no botão
            // do template e o bot não respondia nada. Em mensagem paga isso é
            // o pior resultado possível — gastou o template e ainda pareceu
            // que o sistema travou.
            texto = msg.button?.text || msg.button?.payload || null;
            if (!texto) continue;
          } else {
            // Ignora outros tipos silenciosamente (sticker, reação, etc.)
            continue;
          }

          if (!await reservarWamid(wamid, tenant.id)) continue;
          await processarWebhookMsg(tenant, remetente, texto, wamid, isAudio, null, nomeWa, filialEntrada, null, citado);
          await confirmarWamid(wamid);
        }
      }
    }
  } catch (err) {
    console.error('Erro no webhook:', err);
  }
});

function normalizar(s) {
  return (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

async function atualizarUltMsg(conversaId, conteudo, origem, nome = null) {
  const preview = conteudo.replace(/^\[(Áudio|Imagem|Arquivo)\] /, '').slice(0, 200);
  await db.update(conversas).set({
    ultimaMensagem: preview,
    ultimaMsgEm: new Date(),
    ultimaMsgOrigem: origem,
    ultimaMsgNome: nome,
  }).where(eq(conversas.id, conversaId));
}

// Como a mensagem enviada pelo celular aparece no painel. Não dá para saber
// quem digitou — o aparelho é da equipe, não de um usuário do sistema —, então
// o painel diz de onde veio em vez de inventar um responsável.
const ORIGEM_CELULAR = 'Celular';

function textoDoEco(eco) {
  switch (eco.type) {
    case 'text':     return eco.text?.body || null;
    case 'image':    return `[Imagem]${eco.image?.caption ? ` — "${eco.image.caption}"` : ''}`;
    case 'video':    return `[Vídeo]${eco.video?.caption ? ` — "${eco.video.caption}"` : ''}`;
    case 'audio':    return '[Áudio]';
    case 'document': return `[Documento] ${eco.document?.filename || 'documento'}`;
    default:         return null; // sticker, reação, localização: fora do painel
  }
}

function midiaDoEco(eco) {
  return eco.image?.id || eco.video?.id || eco.audio?.id || eco.document?.id || null;
}

// Grava no painel uma mensagem que o atendente mandou pelo app do celular.
async function processarEcho(tenant, filialEntrada, eco) {
  const destinatario = eco.to;
  const texto = textoDoEco(eco);
  if (!destinatario || !texto) return;

  // Resposta que o dono deu pelo aparelho a um número particular. Sem esta
  // linha a conversa entraria no painel pelo eco da coexistência: a mensagem
  // dele apareceria e só a do contato ficaria de fora — metade de um diálogo
  // privado na fila da equipe, que é pior que o problema original.
  if (numeroParticular(tenant.numerosIgnorados, destinatario)) return;

  // O mesmo webhook pode devolver o que o próprio painel acabou de enviar pela
  // Cloud API. Guardamos o wamid do que sai daqui, então wamid repetido quer
  // dizer que a mensagem já está na conversa — sem isso o balão sairia dobrado.
  const [jaGravada] = await db.select({ id: mensagens.id }).from(mensagens)
    .where(eq(mensagens.wamid, eco.id))
    .limit(1);
  if (jaGravada) return;

  const numeroRecebido = filialEntrada?.whatsappNumberId || tenant.whatsappNumberId || null;

  let [cliente] = await db.select().from(clientes)
    .where(and(eq(clientes.tenantId, tenant.id), eq(clientes.whatsapp, destinatario)))
    .limit(1);

  if (!cliente) {
    [cliente] = await db.insert(clientes).values({
      tenantId: tenant.id,
      whatsapp: destinatario,
      nome: destinatario,
    }).returning();
  }

  let [conversa] = await db.select().from(conversas)
    .where(and(
      eq(conversas.tenantId, tenant.id),
      eq(conversas.clienteId, cliente.id),
      ne(conversas.status, 'encerrada')
    ))
    .limit(1);

  if (!conversa) {
    [conversa] = await db.insert(conversas).values({
      tenantId: tenant.id,
      clienteId: cliente.id,
      status: 'humano',
      filialId: filialEntrada?.id || null,
      numeroRecebidoId: numeroRecebido,
    }).returning();
  }

  await db.insert(mensagens).values({
    conversaId: conversa.id,
    origem: 'agente',
    conteudo: texto,
    wamid: eco.id,
    status: 'enviada',
    agenteNome: ORIGEM_CELULAR,
    midiaUrl: midiaDoEco(eco),
    // Quem respondeu citando no app do celular: o painel mostra a citação
    // igual, senão a conversa fica com uma resposta solta sem referência.
    respondeA: eco.context?.id || null,
  });
  await atualizarUltMsg(conversa.id, texto, 'agente', ORIGEM_CELULAR);

  // Quem respondeu pelo celular assumiu a conversa, igual a quem responde pelo
  // painel — e o bot só se cala em 'humano'/'aguardando'. Sem agenteId de
  // propósito: nenhum usuário do painel é dono dela, e fingir que é faria a
  // conversa sumir da fila de quem deveria acompanhá-la.
  //
  // O que marca o atendimento humano aqui é `atendidaNoCelular`, não o
  // agenteId. Sem ele, o relatório do provedor que atende pelo aparelho dizia
  // que o bot resolveu tudo: o dono trabalhava e não aparecia na própria tela.
  if (conversa.status !== 'humano' || !conversa.atendidaNoCelular) {
    await db.update(conversas)
      .set({ status: 'humano', atendidaNoCelular: true })
      .where(eq(conversas.id, conversa.id));
  }

  registrarAtividade();
}

// Cada mensagem chega num POST separado da Meta, e quem manda "Bom dia" e
// "Oi" em seguida gera dois processamentos em paralelo. Os dois procuravam a
// conversa aberta, nenhum achava (a outra ainda não tinha sido criada — entre
// uma coisa e outra há uma consulta ao SGP de alguns segundos) e os dois
// criavam: o cliente aparecia duplicado na fila, com o bot respondendo duas
// vezes. Enfileirar por remetente resolve na origem e ainda garante que o bot
// responda as mensagens na ordem em que chegaram.
//
// Vale porque o backend roda num processo só. Se um dia houver mais de uma
// instância, isto precisa virar trava no banco.
const filasPorRemetente = new Map();

// Quantas mensagens deste remetente ainda não terminaram: a que está sendo
// processada mais as que chegaram atrás dela. É o que deixa a mensagem do meio
// de uma rajada saber que não é ela quem responde.
const pendentesPorRemetente = new Map();

// O que a mensagem silenciada deixa para a última do lote. O histórico sozinho
// não basta: ele guarda "[Imagem]", não o arquivo, e não sabe se a conversa
// nasceu agora.
const rajadaPorRemetente = new Map();

function chaveFila(tenantId, remetente) {
  return `${tenantId}:${remetente}`;
}

// > 1 porque a própria mensagem em processamento está contada.
function temMensagemAtras(tenantId, remetente) {
  return (pendentesPorRemetente.get(chaveFila(tenantId, remetente)) || 0) > 1;
}

function acumularRajada(tenantId, remetente, dados) {
  const chave = chaveFila(tenantId, remetente);
  const atual = rajadaPorRemetente.get(chave) || {};
  rajadaPorRemetente.set(chave, {
    // Primeira imagem do lote ganha: duas fotos seguidas são quase sempre a
    // mesma coisa fotografada duas vezes, e só uma cabe na chamada do modelo.
    midiaData: atual.midiaData || dados.midiaData || null,
    conversaRecemCriada: atual.conversaRecemCriada || dados.conversaRecemCriada || false,
  });
}

function consumirRajada(tenantId, remetente) {
  const chave = chaveFila(tenantId, remetente);
  const dados = rajadaPorRemetente.get(chave);
  rajadaPorRemetente.delete(chave);
  return dados || {};
}

function processarWebhookMsg(tenant, remetente, ...resto) {
  const chave = chaveFila(tenant.id, remetente);
  pendentesPorRemetente.set(chave, (pendentesPorRemetente.get(chave) || 0) + 1);
  const anterior = filasPorRemetente.get(chave) || Promise.resolve();
  const atual = anterior.catch(() => {}).then(() => processarMensagemRecebida(tenant, remetente, ...resto));
  filasPorRemetente.set(chave, atual);
  const limpar = () => {
    const restantes = (pendentesPorRemetente.get(chave) || 1) - 1;
    if (restantes > 0) pendentesPorRemetente.set(chave, restantes);
    else pendentesPorRemetente.delete(chave);
    if (filasPorRemetente.get(chave) === atual) {
      filasPorRemetente.delete(chave);
      // A rajada acabou sem ninguém consumir o que ficou para trás (erro no
      // meio, cliente que foi para atendimento humano): não deixa o base64 da
      // imagem preso na memória até o próximo deploy.
      rajadaPorRemetente.delete(chave);
    }
  };
  atual.then(limpar, limpar);
  return atual;
}

async function processarMensagemRecebida(tenant, remetente, texto, wamid, isAudio = false, midiaUrl = null, nomeWa = null, filialEntrada = null, midiaData = null, citado = null) {
  registrarAtividade();
  // Config efetiva de envio — usa número/token da filial se ela tiver o próprio
  const wConfig = (filialEntrada?.whatsappToken && filialEntrada?.whatsappNumberId)
    ? { ...tenant, whatsappNumberId: filialEntrada.whatsappNumberId, whatsappToken: filialEntrada.whatsappToken }
    : tenant;

  let [cliente] = await db.select().from(clientes)
    .where(and(eq(clientes.tenantId, tenant.id), eq(clientes.whatsapp, remetente)))
    .limit(1);

  // Contato criado pelo lembrete de fatura com o número do SGP, na outra
  // grafia do nono dígito: é o mesmo cliente, e a conversa do lembrete está
  // nele. Passa a usar o número que a Meta entrega.
  if (!cliente) {
    const outras = variantesTelefoneBR(remetente).filter(v => v !== remetente);
    if (outras.length) {
      [cliente] = await db.select().from(clientes)
        .where(and(eq(clientes.tenantId, tenant.id), inArray(clientes.whatsapp, outras)))
        .limit(1);
      if (cliente) {
        await db.update(clientes).set({ whatsapp: remetente }).where(eq(clientes.id, cliente.id));
        cliente = { ...cliente, whatsapp: remetente };
      }
    }
  }

  if (!cliente) {
    [cliente] = await db.insert(clientes).values({
      tenantId: tenant.id,
      whatsapp: remetente,
      nome: nomeWa || remetente,
    }).returning();
  } else {
    const update = { ultimoContato: new Date() };
    // Atualiza nome com o do WhatsApp se ainda estiver sem nome real
    if (nomeWa && /^\d+$/.test(cliente.nome || '')) {
      update.nome = nomeWa;
    }
    await db.update(clientes).set(update).where(eq(clientes.id, cliente.id));
    if (update.nome) cliente = { ...cliente, nome: update.nome };
  }

  // Enriquece dados do cliente com informações do SGP do provedor
  try {
    const dadosSgp = await buscarDadosCliente(tenant, remetente);
    if (dadosSgp) {
      const update = {};
      if (dadosSgp.nome && !/^\d+$/.test(dadosSgp.nome)) update.nome = dadosSgp.nome;
      if (dadosSgp.contratoId) update.contratoId = dadosSgp.contratoId;
      if (dadosSgp.statusContrato) update.statusContrato = dadosSgp.statusContrato;
      if (dadosSgp.filialNome) update.filialNome = dadosSgp.filialNome;
      if (Object.keys(update).length > 0) {
        await db.update(clientes).set(update).where(eq(clientes.id, cliente.id));
        cliente = { ...cliente, ...update };
      }
    }
  } catch (err) {
    console.error('[SGP] Erro ao enriquecer cliente:', err.message);
  }

  // Verifica se é resposta de NPS pendente ANTES de criar/abrir conversa
  // Isso evita abrir uma nova conversa só para a resposta do NPS
  if (!isAudio) {
    const foiNps = await processarRespostaNps(tenant, remetente, texto, wamid);
    if (foiNps) return;
  }

  let [conversa] = await db.select().from(conversas)
    .where(and(
      eq(conversas.tenantId, tenant.id),
      eq(conversas.clienteId, cliente.id),
      ne(conversas.status, 'encerrada')
    ))
    .limit(1);

  let conversaRecemCriada = false;
  if (!conversa) {
    [conversa] = await db.insert(conversas).values({
      tenantId: tenant.id,
      clienteId: cliente.id,
      status: 'bot',
      filialId: filialEntrada?.id || null,
      numeroRecebidoId: wConfig.whatsappNumberId || null,
    }).returning();
    conversaRecemCriada = true;
  }

  const conteudoCliente = isAudio ? `[Áudio] ${texto}` : texto;
  await db.insert(mensagens).values({
    conversaId: conversa.id,
    origem: 'cliente',
    conteudo: conteudoCliente,
    wamid,
    midiaUrl: midiaUrl || null,
    respondeA: citado,
  });
  await atualizarUltMsg(conversa.id, conteudoCliente, 'cliente');

  // Notificação push para agentes do tenant
  enviarPushParaTenant(tenant.id, {
    title: cliente.nome !== remetente ? cliente.nome : 'Nova mensagem',
    body: isAudio ? '🎤 Áudio recebido' : texto.slice(0, 100),
    tag: conversa.id,
  }).catch(() => {});

  // Se aguardando seleção de filial (legado), reseta para bot e continua normalmente
  if (conversa.status === 'aguardando_filial') {
    await db.update(conversas).set({ status: 'bot' }).where(eq(conversas.id, conversa.id));
    conversa = { ...conversa, status: 'bot' };
  }

  // Conversa já entregue à equipe: a IA sai de cena.
  //
  // 'aguardando' faltava aqui, e é o estado logo depois de transferir, enquanto
  // ninguém assumiu. O bot continuava respondendo por cima da fila e, vendo o
  // mesmo contexto que causou a transferência, mandava ACTION:HANDOFF de novo —
  // o cliente lia "Conversa transferida para atendente humano" duas vezes.
  // Aconteceu em 68 conversas; em 102 o bot falou depois de já ter transferido.
  //
  // A mensagem do cliente continua gravada e o push para a equipe já saiu acima,
  // então nada se perde: só o bot é que para de falar.
  if (conversa.status === 'humano' || conversa.status === 'aguardando') return;

  // Cliente que manda duas mensagens seguidas — "👍" e logo "🤝", ou a frase
  // quebrada em pedaços — recebia uma resposta para cada uma. A fila por
  // remetente já garantia a ordem, mas cada mensagem continuava sendo um turno.
  //
  // Quem tem mensagem atrás de si só grava e sai; a última do lote responde, e
  // aí o histórico já tem todas. Não há espera artificial: o tempo da consulta
  // ao SGP, logo acima, é o que dá à mensagem seguinte a chance de chegar.
  if (temMensagemAtras(tenant.id, remetente)) {
    acumularRajada(tenant.id, remetente, { midiaData, conversaRecemCriada });
    console.log(`[rajada] ${tenant.nome}: mensagem de ${remetente} agrupada com a seguinte`);
    return;
  }

  // Recolhe o que as mensagens silenciadas deixaram. A imagem porque só existe
  // neste parâmetro — sem isso a resposta falaria de um comprovante que o
  // modelo não viu. E a conversa recém-criada porque a saudação do provedor
  // depende dela: quem criou a conversa foi a primeira mensagem do lote, não
  // esta, e sem repassar o cliente nunca seria cumprimentado.
  const herdado = consumirRajada(tenant.id, remetente);
  midiaData = midiaData || herdado.midiaData || null;
  conversaRecemCriada = conversaRecemCriada || herdado.conversaRecemCriada || false;

  // Verifica incidente ativo — responde automaticamente ao cliente
  const [incidenteAtivo] = await db.select().from(incidentes)
    .where(and(eq(incidentes.tenantId, tenant.id), eq(incidentes.status, 'ativo')))
    .orderBy(incidentes.criadoEm)
    .limit(1);
  if (incidenteAtivo) {
    const msg = incidenteAtivo.mensagemBot ||
      `⚠️ *${incidenteAtivo.titulo}*\n\nEstamos cientes do problema e nossa equipe já está trabalhando na solução. Pedimos desculpas pelo transtorno.`;
    await db.insert(mensagens).values({ conversaId: conversa.id, origem: 'bot', conteudo: msg });
    await atualizarUltMsg(conversa.id, msg, 'bot');
    try { await enviarMensagem(wConfig, remetente, msg); } catch {}
    return;
  }

  // Verifica se tenant tem filiais e se conversa já tem filial atribuída
  if (!conversa.filialId) {
    const filiaisAtivas = await db.select().from(filiais)
      .where(and(eq(filiais.tenantId, tenant.id), eq(filiais.ativo, true)))
      .orderBy(filiais.nome);

    if (filiaisAtivas.length > 0) {
      // Tenta roteamento automático via SGP
      let filialId = null;
      if (cliente.filialNome) {
        const match = filiaisAtivas.find(f =>
          normalizar(f.nome).includes(normalizar(cliente.filialNome)) ||
          normalizar(f.cidade).includes(normalizar(cliente.filialNome)) ||
          normalizar(cliente.filialNome).includes(normalizar(f.cidade))
        );
        if (match) filialId = match.id;
      }

      if (filialId) {
        await db.update(conversas).set({ filialId }).where(eq(conversas.id, conversa.id));
        conversa = { ...conversa, filialId };
      }
      // Sem match automático: tenta roteamento por palavra-chave se disponível
      if (!filialId) {
        const regrasFilial = (tenant.horarios?.regrasRoteamento || [])
          .filter(r => r.ativo !== false && r.acao === 'filial' && r.tipo === 'keyword');
        if (regrasFilial.length > 0) {
          const textoLower = texto.toLowerCase();
          for (const regra of regrasFilial) {
            const keywords = (regra.valor || '').split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
            if (keywords.some(k => textoLower.includes(k)) && regra.destinoId) {
              await db.update(conversas).set({ filialId: regra.destinoId }).where(eq(conversas.id, conversa.id));
              conversa = { ...conversa, filialId: regra.destinoId };
              break;
            }
          }
        }
      }
    }
  }

  // Conversa que nasceu de um aviso informativo: a IA não fala nela.
  //
  // O cliente recebeu "salve nosso novo contato" e responde "ok", "quem é?",
  // "obrigado". Nada disso pede atendimento, e o bot se apresentando ali
  // transforma um recado de uma via em conversa — e em mensagem cobrada.
  //
  // A mensagem dele JÁ FOI GRAVADA acima e aparece no painel normalmente: se
  // for algo que mereça resposta, quem responde é o atendente. O silêncio vale
  // só para esta conversa; quando ela fechar, a próxima volta ao normal.
  if (conversa.botSilenciado) {
    console.log(`[silenciada] ${tenant.nome}: ${remetente} respondeu ao aviso informativo — IA não responde`);
    return;
  }

  // Bloqueia bot se conta suspensa por inadimplência
  if (tenant.statusPagamento === 'suspenso') {
    const msg = 'Nosso atendimento automático está temporariamente suspenso. Por favor, entre em contato diretamente com o provedor.';
    try { await enviarMensagem(wConfig, remetente, msg); } catch {}
    return;
  }

  // Verifica limite mensal de IA
  const contagemAtual = await getUso(tenant.id);
  const limiteAtual = getLimite(tenant.plano);
  if (contagemAtual >= limiteAtual) {
    const msgBloqueio = '⛔ Nosso assistente virtual está temporariamente indisponível. Por favor, aguarde ou entre em contato pelo telefone do provedor.';
    await db.insert(mensagens).values({ conversaId: conversa.id, origem: 'bot', conteudo: msgBloqueio });
    try { await enviarMensagem(wConfig, remetente, msgBloqueio); } catch {}
    return;
  }

  // Este cliente está respondendo a um lembrete de fatura?
  //
  // Precisa ficar antes da saudação: quem só avisa que vai pagar não está
  // abrindo conversa, e abrir com "Sou o Júnior, assistente virtual..." para
  // depois dizer "combinado" é apresentação em cima de recado — e mais uma
  // mensagem cobrada. Áudio e mídia ficam de fora: a transcrição pode ter
  // errado e foto com "ok" é comprovante, não promessa.
  // O provedor que não manda lembrete nenhum não paga as duas consultas: sem
  // lembrete no banco a busca só pode voltar vazia.
  const lembrete = (!isAudio && !midiaData && (tenant.lembreteFaturaAtivo || tenant.avisoSuspensaoAtivo))
    ? await lembreteRecenteDoCliente(tenant.id, remetente, wamid).catch(err => {
        console.error('[lembrete] Falha ao procurar lembrete recente:', err.message);
        return null;
      })
    : null;
  // No aviso de internet suspensa isso NÃO vale: o cliente está cortado, e
  // "vou pagar amanhã" vindo dele é justamente o caso do desbloqueio em
  // confiança. Responder "combinado, obrigado" e encerrar deixaria sem
  // internet quem o provedor acabou de convidar a resolver — a IA atende.
  const soAvisouQueVaiPagar = !!lembrete && lembrete.tipo !== 'suspensa'
    && respostaAoLembreteEncerra(texto);

  // Quem toca em "Quero liberar agora" no aviso de internet suspensa não está
  // abrindo conversa: está respondendo a uma mensagem que o provedor mandou
  // minutos antes, com o nome dele dentro. Apresentar-se aqui é apresentação
  // em cima de apresentação — e mais uma mensagem cobrada depois de uma paga.
  const respondeAvisoDeSuspensao = lembrete?.tipo === 'suspensa';

  // Saudação do provedor, antes de qualquer resposta do bot.
  //
  // Vai palavra por palavra, sem passar pelo modelo: é texto de marca, e o
  // provedor espera exatamente o que escreveu. Fica depois das checagens de
  // suspensão e de limite de propósito — abrir com "seja bem-vindo" e emendar
  // "assistente indisponível" seria pior do que não cumprimentar.
  //
  // Cada envio é uma mensagem de WhatsApp a mais, cobrada depois da franquia
  // mensal. Daí a opção entre mandar em toda conversa nova ou só no primeiro
  // contato daquele cliente.
  const saudacao = (tenant.mensagemBoasVindas || '').trim();
  if (saudacao && conversaRecemCriada && !soAvisouQueVaiPagar && !respondeAvisoDeSuspensao) {
    const soNoPrimeiroContato = (tenant.boasVindasQuando || 'primeiro_contato') !== 'sempre';
    // Conta as conversas do cliente: a recém-criada já está no banco, então
    // primeiro contato é exatamente uma.
    const [{ total } = { total: 0 }] = soNoPrimeiroContato
      ? await db.select({ total: sqlRaw`count(*)::int` }).from(conversas)
          .where(and(eq(conversas.tenantId, tenant.id), eq(conversas.clienteId, cliente.id)))
      : [{ total: 1 }];

    if (total <= 1) {
      // Envia primeiro, grava depois com o resultado real. Ao contrário, o
      // painel mostrava a saudação como entregue mesmo quando ela nunca saiu.
      let wamidSaudacao = null;
      let erroSaudacao = null;
      try {
        const apiRes = await enviarMensagem(wConfig, remetente, saudacao);
        wamidSaudacao = apiRes?.messages?.[0]?.id || null;
      } catch (err) {
        erroSaudacao = err.message;
        console.error('[boas-vindas] Falha ao enviar saudação:', err.message);
        // Recusa na hora (token inválido, conta suspensa) também conta para o
        // alerta: nem toda falha espera o webhook de status.
        registrarFalhaEnvio(wConfig.whatsappNumberId, err.message).catch(() => {});
      }
      await db.insert(mensagens).values({
        conversaId: conversa.id,
        origem: 'bot',
        conteudo: saudacao,
        wamid: wamidSaudacao,
        status: erroSaudacao ? 'falhou' : 'enviada',
        erro: erroSaudacao,
      });
      await atualizarUltMsg(conversa.id, saudacao, 'bot');
    }
  }

  // Chama IA
  const historico = await db.select().from(mensagens)
    .where(eq(mensagens.conversaId, conversa.id))
    .orderBy(mensagens.enviadaEm);

  // "Obrigado", "ok", "👍" no fim do atendimento não precisam de IA — cada um
  // custava uma chamada completa, com prompt, contexto do SGP e histórico.
  // Áudio e mídia sempre vão para a IA: a transcrição pode ter errado, e uma
  // foto com "ok" é um comprovante, não um agradecimento.
  // Resposta ao lembrete de fatura ("blz, daqui a pouco pago", "me aguarda
  // mais um pouco"). Quem procura o lembrete é `lembreteRecenteDoCliente`, lá
  // em cima: ele olha por telefone e por tempo, não dentro desta conversa.
  // Procurar dentro dela deixava o recurso mudo justamente nos casos comuns —
  // lembrete de ontem com a conversa já fechada, ou cadastro duplicado pelo
  // nono dígito —, e aí o bot se apresentava e pedia CPF a quem só avisou que
  // ia pagar.
  if (soAvisouQueVaiPagar) {
    const resposta = montarRespostaLembrete(tenant, cliente);
    console.log(`[ia:dispensada] ${tenant.nome} — resposta ao lembrete "${texto.slice(0, 40)}" (agradecida e encerrada)`);
    let wamidResposta = null;
    try {
      const apiRes = await enviarMensagem(wConfig, remetente, resposta);
      wamidResposta = apiRes?.messages?.[0]?.id || null;
    } catch (err) {
      console.error('[ia:dispensada] Falha ao responder lembrete:', err.message);
    }
    await db.insert(mensagens).values({
      conversaId: conversa.id, origem: 'bot', conteudo: resposta,
      wamid: wamidResposta, status: 'enviada',
    });
    if (tenant.encerrarSemAtendente !== false) {
      await db.insert(mensagens).values({
        conversaId: conversa.id, origem: 'bot',
        conteudo: '[Sistema] Conversa encerrada: o cliente respondeu ao lembrete de fatura confirmando que vai pagar.',
      });
      await db.update(conversas)
        .set({ status: 'encerrada', encerradaEm: new Date() })
        .where(eq(conversas.id, conversa.id));
    }
    await atualizarUltMsg(conversa.id, resposta, 'bot');
    return;
  }

  if (!isAudio && !midiaData) {
    const ultimaDoAtendimento = [...historico].reverse().find(m =>
      m.origem !== 'cliente' && !/^\[(Sistema|Arquivo|Template)\]/.test(m.conteudo || '')
    );
    const dispensa = dispensaIa(texto, ultimaDoAtendimento?.conteudo);
    if (dispensa) {
      console.log(`[ia:dispensada] ${tenant.nome} — "${texto.slice(0, 40)}"${dispensa.responder ? ' (respondida sem IA)' : ''}`);
      if (dispensa.responder) {
        let wamidResposta = null;
        try {
          const apiRes = await enviarMensagem(wConfig, remetente, dispensa.responder);
          wamidResposta = apiRes?.messages?.[0]?.id || null;
        } catch (err) {
          console.error('[ia:dispensada] Falha ao responder:', err.message);
        }
        await db.insert(mensagens).values({
          conversaId: conversa.id,
          origem: 'bot',
          conteudo: dispensa.responder,
          wamid: wamidResposta,
          status: 'enviada',
        });
        await atualizarUltMsg(conversa.id, dispensa.responder, 'bot');
      }
      return;
    }
  }

  // Fora do horário o assistente continua atendendo — só precisa saber que não
  // há atendente humano para assumir e quando a equipe retorna.
  const humanoDisponivel = dentroDoHorario(tenant.horarios);
  // Comprovante chegando: o bot precisa saber se o provedor mandou PIX, boleto
  // ou lembrete para este cliente nos últimos dias, mesmo que tenha sido em
  // outra conversa. Sem isso ele lê um comprovante solto e presume pagamento
  // feito por fora. Só consulta quando veio mídia — é aí que mora o
  // comprovante, e são poucas mensagens por dia.
  const cobrancaRecente = midiaData
    ? await cobrancaEnviadaRecente(tenant.id, remetente).catch(err => {
        console.error('[comprovante] Falha ao procurar cobrança recente:', err.message);
        return null;
      })
    : null;

  const resultado = await processarMensagem(tenant, conversa, historico, texto, remetente, midiaData, {
    humanoDisponivel,
    cobrancaRecente,
    proximoRetorno: humanoDisponivel ? null : proximoAtendimento(tenant.horarios),
    // A IA não enxerga o lembrete: ele é mensagem de sistema, e muitas vezes
    // nem está nesta conversa. Sem este aviso ela tratava "me aguarda mais um
    // pouco" como alguém chegando do nada e pedia CPF.
    lembrete,
  });

  if (resultado.tag) {
    const tagAtual = Array.isArray(conversa.tags) ? conversa.tags[0] : null;
    if (!tagAtual || tagAtual === 'Outros') {
      await db.update(conversas)
        .set({ tags: JSON.stringify([resultado.tag]) })
        .where(eq(conversas.id, conversa.id));
    }
  }

  // Cliente provou quem é com CPF/CNPJ: guarda para as próximas mensagens desta
  // conversa consultarem o SGP por ele, e não pelo telefone — que pode não estar
  // vinculado lá e faria o bot pedir o documento de novo a cada resposta.
  if (resultado.documentoValidado && resultado.documentoValidado !== conversa.documentoValidado) {
    await db.update(conversas)
      .set({ documentoValidado: resultado.documentoValidado })
      .where(eq(conversas.id, conversa.id))
      .catch(err => console.error('[Webhook] Falha ao gravar documento validado:', err.message));
  }

  // Incrementa contador de uso IA (fire-and-forget em caso de erro)
  incrementarUso(tenant).catch(err => console.error('[limites] Erro ao incrementar uso:', err.message));

  if (resultado.resposta) {
    // Código de pagamento vai sozinho num balão: no celular, copiar é segurar a
    // mensagem, e isso copia ela inteira. Resposta sem código sai igual a antes.
    const blocos = dividirEmBlocos(resultado.resposta);
    for (const [i, bloco] of blocos.entries()) {
      // Os botões acompanham o último balão, que é onde está a pergunta.
      const comBotoes = resultado.botoes?.length && i === blocos.length - 1;
      let botWamid = null;
      let erroEnvio = null;
      try {
        // Um de cada vez, esperando o anterior: dois envios em paralelo podem
        // chegar fora de ordem no WhatsApp, e aí o código cai antes do label.
        const apiRes = comBotoes
          ? await enviarBotoes(wConfig, remetente, bloco, resultado.botoes)
          : await enviarMensagem(wConfig, remetente, bloco);
        botWamid = apiRes?.messages?.[0]?.id || null;
      } catch (err) {
        erroEnvio = err.message;
        console.error('Erro ao enviar resposta IA:', err.message);
        registrarFalhaEnvio(wConfig.whatsappNumberId, err.message).catch(() => {});
        // Botão é enfeite; a pergunta não pode se perder junto com ele.
        if (comBotoes) {
          try {
            const apiRes = await enviarMensagem(wConfig, remetente, bloco);
            botWamid = apiRes?.messages?.[0]?.id || null;
            erroEnvio = null;
          } catch (err2) {
            erroEnvio = err2.message;
            console.error('Erro ao reenviar sem botões:', err2.message);
          }
        }
      }
      await db.insert(mensagens).values({
        conversaId: conversa.id,
        origem: 'bot',
        conteudo: bloco,
        wamid: botWamid,
        // Sem wamid a Meta não aceitou nada: o balão não pode se passar por
        // enviado, senão ninguém descobre que o cliente ficou sem resposta.
        status: erroEnvio ? 'falhou' : 'enviada',
        erro: erroEnvio,
      });
    }
    // A prévia da lista leva a resposta inteira, não o último balão: dividida, a
    // conversa poderia terminar num código de pagamento e a lista de conversas
    // mostraria uma parede de números no lugar do assunto.
    await atualizarUltMsg(conversa.id, resultado.resposta, 'bot');
  }

  for (const midia of resultado.midias || []) {
    try {
      // O arquivo pode vir pronto do SGP (quando exige POST autenticado) ou
      // como URL pública para baixar.
      const { buffer, mimeType } = midia.buffer
        ? { buffer: midia.buffer, mimeType: midia.mimeType }
        : await baixarArquivoUrl(midia.url);
      const { id: mediaId } = await uploadMidia(wConfig, buffer, mimeType || 'application/pdf', midia.nome);
      await enviarMidia(wConfig, remetente, mediaId, 'document', midia.nome);
      const conteudoMidia = `[Arquivo] ${midia.nome}`;
      await db.insert(mensagens).values({
        conversaId: conversa.id,
        origem: 'bot',
        conteudo: conteudoMidia,
        midiaUrl: mediaId,
        status: 'enviada',
      });
      await atualizarUltMsg(conversa.id, conteudoMidia, 'bot');
    } catch (err) {
      console.error('[Webhook] Erro ao enviar mídia do bot:', err.message);
    }
  }

  if (resultado.devePelearHumano) {
    await realizarHandoff(tenant, conversa, cliente, resultado.motivo, wConfig);
  } else if (resultado.encerrar && resultado.resposta && tenant.encerrarSemAtendente !== false) {
    // Comprovante pago pelo código do provedor: nada mais a resolver. Se o
    // cliente escrever de novo, abre conversa nova, como no lembrete.
    console.log(`[ia:encerrada] ${tenant.nome} — comprovante pelo código do provedor`);
    await db.insert(mensagens).values({
      conversaId: conversa.id, origem: 'bot',
      conteudo: '[Sistema] Conversa encerrada: o cliente enviou comprovante pago pelo código do provedor.',
    });
    await db.update(conversas)
      .set({ status: 'encerrada', encerradaEm: new Date() })
      .where(eq(conversas.id, conversa.id));
  }
}


export default router;
