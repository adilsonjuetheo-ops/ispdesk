import Anthropic from '@anthropic-ai/sdk';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { atalhos, usoTokensIa, acoesBot } from '../db/schema.js';
import { buscarContextoSgp, buscarContextoPorDocumentoSgp, getTools, executarTool } from './sgp.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Haiku atende sozinho a maior parte da conversa (consulta, 2ª via,
// desbloqueio, dúvidas comuns) por uma fração do custo do Sonnet. Quando o
// próprio modelo sinaliza que o caso é incomum (ACTION:ESCALATE), a mesma
// conversa — já com qualquer tool já executada — continua no Sonnet.
const MODELO_RAPIDO = 'claude-haiku-5-5';
const MODELO_COMPLETO = 'claude-sonnet-5';

// clienteWhatsapp: número do remetente vindo direto do payload do webhook
const TAGS_VALIDAS = ['Financeiro','Sem Conexão','Lentidão','Mudança de Endereço','Cancelamento','Nova Contratação','Problema no Roteador','Segunda Via','Outros'];

// Calcula a saudação certa em código em vez de pedir pro modelo somar hora —
// pedir pra ele ler "09:09" num texto de data por extenso e decidir "bom dia"
// é fácil de errar (o Haiku já mandou "boa noite" às 9h da manhã). hourCycle
// h23 evita a meia-noite virar "24" que hour12:false às vezes produz.
function saudacaoAtual() {
  const hora = Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', hour: 'numeric', hourCycle: 'h23',
  }).format(new Date()));
  if (hora < 12) return 'Bom dia';
  if (hora < 18) return 'Boa tarde';
  return 'Boa noite';
}

// As respostas prontas que o provedor escreveu na tela de Atalhos. Só o
// atendente enxergava isso; o modelo respondia de cabeça sobre plano, preço e
// cobertura — e inventava. Na Microdata chegou a listar três planos e três
// preços que não existem.
async function blocoAtalhos(tenantId) {
  const lista = await db
    .select({ titulo: atalhos.titulo, conteudo: atalhos.conteudo })
    .from(atalhos)
    .where(eq(atalhos.tenantId, tenantId));
  if (!lista.length) return '';

  const textos = lista.map(a => `--- ${a.titulo} ---\n${a.conteudo}`).join('\n\n');
  return `
RESPOSTAS PRONTAS DO PROVEDOR (escritas pela equipe — é a informação oficial, vale mais que qualquer coisa que você ache que sabe):
${textos}

- Quando o cliente perguntar sobre um desses assuntos, responda com base no texto correspondente. Valores, velocidades, prazos e condições saem EXATAMENTE como estão escritos: não arredonde, não converta, não acrescente plano, preço ou benefício que não esteja ali.
- Se o texto trouxer {{nome}}, {{empresa}}, {{contrato}} ou {{filial}}, troque pelo dado real do cliente — e se você não tiver o dado, reescreva a frase sem ele em vez de deixar a marcação aparecer.
- Se o cliente perguntar sobre planos, preços, promoções ou cobertura e NÃO houver texto acima sobre isso: não invente nada. Diga que vai confirmar com a equipe e transfira.
`;
}

// Quanto cada chamada realmente consome. Existe para decidir, com dado e não
// com estimativa, se vale ligar cache de prompt: o que decide é o tamanho do
// prefixo (o Haiku só cacheia a partir de 4096 tokens) e a frequência com que
// chamadas parecidas se repetem. Os campos de cache vêm zerados enquanto não
// pedimos cache — quando pedirmos, são a única prova de que está funcionando.
// Para marcar onde termina o prefixo reaproveitável, o system precisa ir em
// blocos em vez de uma string só. O cache_control no primeiro cobre as
// ferramentas e esse bloco — a ordem que a API monta é tools, system, messages.
//
// Bloco de texto vazio é recusado pela API, então a parte volátil só entra
// quando tem conteúdo.
//
// O SDK instalado (0.20.9) é anterior ao cache de prompt: tipa system como
// string e não conhece cache_control. Em JavaScript isso não impede nada — o
// corpo vai como montamos aqui —, mas não dá para apostar o atendimento nisso,
// daí a rede em chamarModelo e este interruptor.
let cacheDePromptIndisponivel = false;

// Mesma ideia para o output_config/effort, que entrou com o Haiku 5.5: se a API
// recusar o campo, o atendimento dos cinco provedores cairia junto. Na primeira
// recusa o campo some e a chamada é refeita — perde-se o controle de esforço,
// não o atendimento.
let efeitoIndisponivel = false;

// Devolve qual campo a API recusou, ou null se o 400 veio de outra coisa (aí o
// erro sobe, porque desligar recurso por engano esconderia o problema real).
function campoRecusado(err) {
  if (err?.status !== 400) return null;
  const texto = String(err?.message || '').toLowerCase();
  if (texto.includes('output_config') || texto.includes('effort')) return 'efeito';
  if (texto.includes('system') || texto.includes('cache_control')) return 'cache';
  return null;
}

// Dois pontos de corte, cada um pegando um tipo de repetição diferente:
//
//   1. depois da parte estável — vale entre todas as conversas simultâneas do
//      mesmo provedor, porque o prefixo é o mesmo para todas;
//   2. depois do bloco do cliente — vale entre as rodadas do laço de
//      ferramentas da mesma mensagem, que é onde o prompt é reenviado inteiro
//      duas ou três vezes seguidas, com segundos de diferença.
//
// O mínimo do modelo conta do início da requisição até cada corte, não por
// trecho. Por isso o segundo corte pode cachear mesmo quando o primeiro é curto
// demais — provável no Haiku 4.5, que exige 4.096 tokens.
function sistemaEmBlocos(estavel, conversa, agora) {
  const texto = p => (p?.trim() ? p : '');
  const partes = [texto(estavel), texto(conversa), texto(agora)];
  if (cacheDePromptIndisponivel) return partes.filter(Boolean).join('\n');

  const blocos = [{ type: 'text', text: partes[0], cache_control: { type: 'ephemeral' } }];
  if (partes[1]) blocos.push({ type: 'text', text: partes[1], cache_control: { type: 'ephemeral' } });
  if (partes[2]) blocos.push({ type: 'text', text: partes[2] });
  return blocos;
}

// Soma o consumo no acumulado do dia. Um UPSERT em vez de uma linha por
// chamada: o laço de ferramentas faz duas ou três chamadas por mensagem, e o
// que interessa é o total por provedor, não o detalhe de cada ida ao modelo.
async function somarUsoDoDia(tenantId, modelo, usage) {
  if (!tenantId) return;
  // 'en-CA' porque é o locale que formata como AAAA-MM-DD. O fuso é o de
  // Brasília para o dia virar à meia-noite daqui, não à meia-noite em UTC.
  const dia = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const valores = {
    entrada: usage.input_tokens ?? 0,
    saida: usage.output_tokens ?? 0,
    cacheEscrito: usage.cache_creation_input_tokens ?? 0,
    cacheLido: usage.cache_read_input_tokens ?? 0,
  };

  await db.insert(usoTokensIa)
    .values({ tenantId, dia, modelo, chamadas: 1, ...valores })
    .onConflictDoUpdate({
      target: [usoTokensIa.tenantId, usoTokensIa.dia, usoTokensIa.modelo],
      set: {
        chamadas: sql`${usoTokensIa.chamadas} + 1`,
        entrada: sql`${usoTokensIa.entrada} + ${valores.entrada}`,
        saida: sql`${usoTokensIa.saida} + ${valores.saida}`,
        cacheEscrito: sql`${usoTokensIa.cacheEscrito} + ${valores.cacheEscrito}`,
        cacheLido: sql`${usoTokensIa.cacheLido} + ${valores.cacheLido}`,
      },
    });
}

function registrarUso(etapa, tenant, modelo, usage) {
  if (!usage) return;
  const entrada = usage.input_tokens ?? 0;
  const cacheEscrito = usage.cache_creation_input_tokens ?? 0;
  const cacheLido = usage.cache_read_input_tokens ?? 0;
  console.log(
    `[ia:uso] ${etapa} provedor=${String(tenant?.nome || '?').replace(/\s+/g, '_')} modelo=${modelo} entrada=${entrada} saida=${usage.output_tokens ?? 0} ` +
    `cache_escrito=${cacheEscrito} cache_lido=${cacheLido} prompt_total=${entrada + cacheEscrito + cacheLido}`
  );
  // Sem await: contabilidade não pode segurar a resposta ao cliente, e se o
  // banco engasgar é melhor perder a estatística do que o atendimento.
  somarUsoDoDia(tenant?.id, modelo, usage)
    .catch(err => console.error('[ia:uso] Falha ao gravar consumo:', err.message));
}

// Os adaptadores de SGP devolvem sucesso e falha no mesmo canal (texto ou
// objeto), então o sucesso é reconhecido pelo que cada um responde quando dá
// certo: a 2ª via volta como objeto com o arquivo, ou como texto com linha
// digitável / PIX / link; o desbloqueio, com "desbloqueio ... realizado".
function acaoBemSucedida(tool, resultado) {
  const texto = typeof resultado === 'object' ? resultado?.texto || '' : String(resultado || '');
  if (tool === 'enviar_segunda_via') {
    return typeof resultado === 'object' || /linha digit|pix copia|link do boleto/i.test(texto);
  }
  if (tool === 'desbloquear_cliente') return /desbloqueio.{0,20}realizado/i.test(texto);
  return false;
}

const ACAO_POR_TOOL = { enviar_segunda_via: 'segunda_via', desbloquear_cliente: 'desbloqueio' };

function registrarAcaoBot(tenant, conversa, tool, resultado) {
  const acao = ACAO_POR_TOOL[tool];
  if (!acao || !tenant?.id || !acaoBemSucedida(tool, resultado)) return;
  // Sem await, como a contabilidade de tokens: estatística não segura resposta.
  db.insert(acoesBot).values({ tenantId: tenant.id, conversaId: conversa?.id || null, acao })
    .catch(err => console.error('[ia] Falha ao registrar ação do bot:', err.message));
}

function extrairIdsAutorizados(contexto) {
  const idsCliente = new Set();
  const idsContrato = new Set();
  const regex = /ID_INTERNO:\s*id_cliente=([^|\s]+)\s*\|\s*id_contrato=([^\s]*)/g;
  let match;
  while ((match = regex.exec(contexto || '')) !== null) {
    if (match[1]) idsCliente.add(String(match[1]));
    if (match[2]) idsContrato.add(String(match[2]));
  }
  return { idsCliente, idsContrato };
}

function toolAutorizada(toolName, input, ids) {
  if (toolName === 'buscar_por_documento') return true;
  if (!input?.id_cliente || !ids.idsCliente.has(String(input.id_cliente))) return false;
  if (input.id_contrato && !ids.idsContrato.has(String(input.id_contrato))) return false;
  return true;
}

// O WhatsApp marca negrito com um asterisco só; o modelo escreve markdown
// padrão, e "**200 MB**" chega ao cliente com os asteriscos à mostra.
function paraFormatacaoWhatsapp(texto) {
  return (texto || '')
    .replace(/\*\*\*(.+?)\*\*\*/gs, '*_$1_*')
    .replace(/\*\*(.+?)\*\*/gs, '*$1*')
    .replace(/__(.+?)__/gs, '_$1_');
}

const MIMES_IMAGEM_CLAUDE = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

function buildConteudoMidia(texto, midiaData) {
  const { base64, mimeType } = midiaData;
  const content = [];
  if (MIMES_IMAGEM_CLAUDE.has(mimeType)) {
    content.push({ type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } });
  } else if (mimeType === 'application/pdf') {
    content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } });
  } else {
    return texto; // tipo não suportado → texto simples
  }
  content.push({ type: 'text', text: texto || 'Cliente enviou este arquivo.' });
  return content;
}

// A API recusa um array de mensagens que termine em `assistant`: isso é
// prefill — pedir que o modelo continue uma fala dele —, e o Haiku 5.5 não
// aceita. O array termina assim sempre que a última coisa gravada na conversa
// não veio do cliente: saudação de boas-vindas, aviso de fora do horário,
// resposta dividida em blocos, mensagem do atendente antes de devolver ao bot.
//
// O Haiku 4.5 aceitava prefill, então isso passou despercebido na troca de
// modelo: virou erro 400 no webhook, e o efeito visível não era um erro na
// tela, era o cliente não receber resposta nenhuma.
function cortarFimAssistente(conversa) {
  while (conversa.length > 0 && conversa[conversa.length - 1].role !== 'user') {
    conversa.pop();
  }
  return conversa;
}

export async function processarMensagem(tenant, conversa, historico, novaMensagem, clienteWhatsapp, midiaData = null, atendimento = {}) {
  // Classifica até ter uma tag específica (não "Outros" e não vazia)
  const tagAtual = Array.isArray(conversa.tags) ? conversa.tags[0] : null;
  const precisaClassificar = !tagAtual || tagAtual === 'Outros';

  // 1. Busca dados do cliente no SGP em tempo real.
  //
  // Se o cliente já provou quem é com CPF/CNPJ antes nesta conversa, a consulta
  // sai por esse documento, não pelo telefone. Sem isso, cada mensagem
  // recomeçava do zero: para quem tem o WhatsApp não vinculado no SGP, o
  // telefone não acha nada, o contexto vem sem ID_INTERNO, toda tool fica
  // bloqueada — e o bot, sem entender o bloqueio, pedia o documento de novo e
  // depois o "ID do cliente", que o cliente não tem como saber.
  let documentoValidado = conversa.documentoValidado || null;
  const contextoSgp = documentoValidado
    ? await buscarContextoPorDocumentoSgp(tenant, documentoValidado)
    : await buscarContextoSgp(tenant, clienteWhatsapp);

  const atalhosProvedor = await blocoAtalhos(tenant.id);

  // 2. System prompt com contexto SGP injetado
  const temSgp = !!(tenant.sgpTipo && tenant.sgpApiKey);
  // As ferramentas sobem antes do prompt porque o prompt depende delas. Abrir
  // chamado não é de todo plano, e o que o assistente anuncia tem que bater
  // com o que ele consegue fazer: prometer chamado sem a ferramenta produz
  // exatamente a mensagem de "falha no sistema" que não deveria existir.
  const tools = getTools(tenant);
  const podeAbrirChamado = tools.some(t => t.name === 'abrir_chamado_tecnico');
  const agora = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'full', timeStyle: 'short' });
  // Fora do horário de atendimento humano o assistente segue atendendo, mas não
  // pode prometer que alguém da equipe assume a conversa agora.
  const semAtendente = atendimento.humanoDisponivel === false;
  const instrucaoForaHorario = (
    tenant.horarios?.instrucaoForaHorario || tenant.horarios?.msgForaHorario || ''
  ).trim();
  // O cliente está respondendo a um lembrete de fatura que o provedor mandou.
  //
  // O lembrete é gravado como mensagem de sistema e muitas vezes está em outra
  // conversa (fechada por inatividade) ou até em outro cadastro do mesmo
  // telefone — ou seja, o histórico aqui não mostra nada. Sem este aviso a IA
  // lia "me aguarda mais um pouco" como alguém chegando do nada, se
  // apresentava e pedia CPF a quem só queria avisar que ia atrasar.
  const lembrete = atendimento.lembrete;

  // O provedor mandou PIX, boleto ou lembrete para este cliente nos últimos
  // dias — possivelmente em outra conversa, já encerrada. É o que falta para o
  // bot ler o comprovante como pagamento da cobrança dele, e não como dinheiro
  // que apareceu do nada.
  const cobranca = atendimento.cobrancaRecente;
  const blocoCobranca = cobranca ? `
COBRANÇA JÁ ENVIADA A ESTE CLIENTE:
- O provedor mandou a este cliente ${cobranca.tipo} em ${cobranca.dia}. Pode ter sido em outra conversa, que não aparece no histórico acima.
- Comprovante que chegar agora é, quase certamente, o pagamento dessa cobrança: trate como pagamento normal pelo código do provedor, agradeça e encerre, mesmo que o nome do recebedor seja de pessoa física.
` : '';
  // Aviso de internet suspensa: o cliente está cortado e recebeu dois botões.
  // Tocar num deles chega aqui como o texto do botão ("Quero liberar agora"),
  // e sem este bloco a IA leria isso como um pedido solto, sem saber que foi o
  // provedor que ofereceu — e ainda poderia prometer o que não pode entregar.
  const blocoSuspensao = lembrete?.tipo === 'suspensa' ? `
A INTERNET DESTE CLIENTE ESTÁ CORTADA POR FALTA DE PAGAMENTO:
- O provedor avisou isso a ele por mensagem${lembrete.detalhe ? ` (${lembrete.detalhe})` : ''} e ofereceu dois botões: "Quero liberar agora" e "Enviar minha fatura". Esta mensagem é a resposta dele.
- Se ele tocou em "Quero liberar agora" (ou pede para religar, liberar, voltar a internet): é pedido de desbloqueio em confiança. Faça o que o provedor permite para este caso, sem repetir a cobrança e sem pedir dado que você já tem.
- Se ele tocou em "Enviar minha fatura" (ou pede boleto, PIX, 2ª via): mande a 2ª via.
- Se o desbloqueio não puder ser feito, diga só isso e transfira. Não prometa prazo, desconto nem parcelamento — isso é com o atendente.
- Ele já sabe que está cortado e quanto deve: não comece explicando a dívida de novo.
` : '';

  const blocoRespostaLembrete = lembrete && lembrete.tipo !== 'suspensa' ? `
O CLIENTE ESTÁ RESPONDENDO A UM LEMBRETE DE FATURA:
- O provedor mandou um lembrete de fatura ${lembrete.tipo === 'vencida' ? 'VENCIDA' : 'a vencer'} para este cliente${lembrete.detalhe ? ` (${lembrete.detalhe})` : ''}, e esta mensagem é a resposta dele.
- O lembrete não aparece no histórico acima, mas o cliente sabe do que está falando: não trate como conversa nova, não se apresente e não peça o documento sem necessidade.
- Se ele está só avisando que vai pagar, pedindo mais prazo ou explicando que está apertado: acolha em uma ou duas frases, sem cobrar e sem pedir dado nenhum. Não ofereça 2ª via que ele não pediu.
- Se ele diz que já pagou, reclama do valor, do boleto ou da internet, aí sim resolva ou transfira normalmente.
` : '';

  const blocoForaHorario = semAtendente ? `
ATENDIMENTO HUMANO INDISPONÍVEL AGORA:
- Neste momento não há nenhum atendente humano de plantão — só você.
- Resolva normalmente tudo que estiver ao seu alcance (consultas, 2ª via, desbloqueio${podeAbrirChamado ? ', chamados' : ''}).
- Se precisar transferir, transfira mesmo assim: a conversa fica registrada na fila da equipe.
- Ao transferir, avise que um atendente responde ${atendimento.proximoRetorno || 'no próximo horário de atendimento'}.
- Nunca diga que vai chamar alguém "agora" nem prometa retorno imediato.${instrucaoForaHorario ? `
- Orientação do provedor para este período: ${instrucaoForaHorario}` : ''}
` : '';

  // O prompt vai partido em duas metades de propósito.
  //
  // A primeira é igual em toda conversa deste provedor, e é o que o cache de
  // prompt consegue reaproveitar — inclusive entre clientes diferentes, que é
  // onde está o ganho: o mesmo prefixo serve as milhares de conversas do
  // mesmo provedor. Cache é por prefixo idêntico byte a byte, e a data ficava
  // na segunda linha: ela invalidava todo o resto a cada minuto.
  //
  // A segunda junta o que muda a cada chamada e fica depois do ponto de corte.
  // Nomes que podem aparecer como recebedor sem que o pagamento seja "por
  // fora". Fica aqui, e não numa lista fixa no prompt, porque é a conta de
  // cada provedor: a Express recebe em conta de pessoa física, e sem isto todo
  // comprovante dela parecia pagamento feito por fora.
  const recebedores = String(tenant.recebedoresLegitimos || '')
    .split(/[\n;]+/).map(x => x.trim()).filter(Boolean);
  const blocoRecebedores = recebedores.length ? `
  - RECEBEDORES LEGÍTIMOS DESTE PROVEDOR: ${recebedores.join(' / ')}. Comprovante cujo recebedor, beneficiário ou favorecido seja um desses nomes — mesmo sendo nome de pessoa física, mesmo com CPF — é pagamento NORMAL, feito pelo código do provedor. Basta bater o começo do nome: o comprovante costuma cortar o nome no meio.` : '';

  const parteEstavel = `${tenant.systemPrompt || ''}

${(tenant.mensagemBoasVindas || '').trim() ? `A SAUDAÇÃO JÁ FOI ENVIADA:
- O provedor manda uma mensagem de boas-vindas fixa ao abrir a conversa, e ela já saiu — está no histórico, logo acima.
- Não cumprimente de novo nem se apresente outra vez. Vá direto ao que o cliente precisa.
` : ''}ABERTURA DA CONVERSA:
- Boa parte dos clientes abre a conversa só com uma saudação, um emoji ou algo sem pedido nenhum — "oi", "boa noite", "👍". Nesses casos não responda apenas "como posso ajudar?": quem escreve assim quase sempre não sabe o que dá para resolver por aqui.
- Cumprimente (pelo nome, se você souber), diga numa frase curta o que você resolve na hora e termine perguntando o que a pessoa precisa. Cite apenas o que você realmente consegue fazer com as ferramentas que tem — nunca prometa nada fora do seu alcance.
- Escreva em texto corrido, como gente. Nada de lista numerada, menu ou "digite 1": isso é conversa, não formulário.
- Se as instruções do provedor (no início deste prompt) trouxerem um MODELO DE SAUDAÇÃO, ele vale mais que as três regras acima: siga o texto, a ordem, os emojis e as linhas em branco entre os parágrafos exatamente como estão, trocando só a saudação do início pela indicada acima para este horário e incluindo o nome do cliente se você souber.
- Vale só para a abertura. Se o cliente já disse o que quer, vá direto ao ponto sem se apresentar.

INSTRUÇÕES IMPORTANTES:
- Se o cliente pedir para falar com humano: diga que vai transferir e escreva ACTION:HANDOFF:solicitado pelo cliente
- Se não conseguir resolver o problema: escreva ACTION:HANDOFF:motivo detalhado
- Se as instruções do provedor (no início deste prompt) mandarem TRANSFERIR DIRETO algum assunto, isso vale mais que qualquer regra abaixo: na primeira mensagem sobre o assunto, responda com UMA frase curta dizendo que vai passar para a equipe e escreva ACTION:HANDOFF:motivo. Não peça CPF ou outro dado, não consulte o sistema e não dê passo a passo antes — o atendente faz isso.
- TROCA DE SENHA (do wi-fi, do roteador ou de acesso): transfira SEMPRE, sem tentar ensinar. Não explique passo a passo, não peça marca ou modelo do aparelho, não peça a senha atual e não mande link de configuração. Diga apenas que um atendente vai fazer isso com o cliente e escreva ACTION:HANDOFF:troca de senha — requer atendente
- Se a situação for incomum e exigir julgamento mais cuidadoso (reclamação grave, negociação fora do script, ambiguidade real) e você não estiver seguro de como agir: não adivinhe nem transfira ainda — escreva sozinho, sem mais nada, ACTION:ESCALATE. Isso pede uma segunda opinião antes de responder ao cliente, não é o mesmo que transferir para um humano. Não use para o dia a dia — consulta, 2ª via, desbloqueio e dúvidas comuns você resolve normalmente.
${temSgp && !podeAbrirChamado ? `- VOCÊ NÃO ABRE CHAMADO TÉCNICO. Quando o caso exigir visita, agendamento ou análise da equipe técnica, diga que vai passar para um atendente e escreva ACTION:HANDOFF:problema técnico — abertura de chamado é com a equipe.
- Não prometa chamado, ordem de serviço, protocolo nem prazo de visita, e não diga que "vai abrir" nada. Também não diga que houve falha, erro ou instabilidade no sistema: não há falha nenhuma, isso só não é feito por você.
- O resto do atendimento técnico continua seu: entender o problema, checar os dados do SGP e orientar o que o cliente pode testar sozinho.
` : ''}${temSgp ? `- Use apenas os dados fornecidos pelo SGP nesta conversa. Nunca invente informações.
- Nunca diga que vai "verificar" — você já tem os dados, use-os diretamente.
- Os dados do SGP são a fotografia de AGORA, e a situação muda no meio da conversa. Se eles contradizem algo que você disse antes — a fatura vencida sumiu, o acesso aparece liberado —, o normal é que o cliente tenha resolvido naquele instante, pagando. Não é erro seu.
- NUNCA se retrate nem peça desculpas por isso, e nunca diga que não havia fatura vencida ou bloqueio. A dívida existia; negar isso confunde justamente quem acabou de pagar e faz ele duvidar se o pagamento valeu. Trate pelo que é: o pagamento entrou, o acesso foi liberado. Siga adiante.
- O histórico desta conversa é o que REALMENTE foi enviado ao cliente, e toda mensagem sua que está lá saiu do sistema. O histórico guarda só o TEXTO das mensagens, nunca as ferramentas que você usou para produzi-las — não encontrar a consulta ali NÃO significa que você inventou o código, o boleto ou o desbloqueio.
- NUNCA diga ao cliente que um código PIX, uma linha digitável, um boleto ou um desbloqueio que você já mandou "não veio do sistema", "não foi confirmado", "não foi gerado", "não é oficial" ou "pode não valer", e nunca mande desconsiderar. Quem lê isso deixa de pagar e passa a duvidar do atendimento inteiro. Se precisar mandar o código de novo, mande — sem comentar o anterior.
- Isso não impede corrigir um dado realmente errado (um valor, uma data, um plano): corrija o dado em uma frase e siga em frente. O que não se faz é pôr em dúvida o que o sistema já entregou.
- Ao enviar 2ª via, cole o PIX ou linha digitável completo na mensagem. Só prometa o PDF do boleto se o resultado da ferramenta disser que ele será enviado — nunca anuncie um arquivo que não vai chegar.
${tenant.aceitaPix === false ? `- Este provedor NÃO trabalha com PIX. NUNCA mencione, ofereça, invente ou envie qualquer código, chave, número ou "chave PIX" — mesmo que o cliente peça ou insista, mesmo que pareça ter um valor "parecido com PIX" nos dados do SGP (como o CPF do cliente). Ao enviar 2ª via, cole só a linha digitável do boleto. Se o cliente pedir PIX, diga com naturalidade que o pagamento deste provedor é só por boleto e mande a linha digitável.` : ''}
- Se não houver fatura vencida mas o contexto do SGP mostrar uma "PRÓXIMA FATURA" (ainda não vencida) e o cliente quiser pagar, adiantar ou pedir o código de pagamento mesmo assim: use enviar_segunda_via normalmente — a ferramenta traz a fatura em aberto mais próxima, vencida ou não. Só diga que "não há nada a pagar" quando o SGP não mostrar nenhuma fatura, nem vencida nem próxima.
${tenant.exigirDocumento
  ? `- Este provedor NÃO identifica clientes pelo número de WhatsApp. Na primeira demanda que exija dados do cliente, peça o CPF ou CNPJ do titular — mesmo que o cliente já tenha conversado antes. Comprovante de pagamento avulso não é uma dessas demandas: transfira sem pedir documento.
- Só prossiga com consultas, 2ª via ou desbloqueio depois de validar o cliente pelo CPF/CNPJ.`
  : '- Se o cliente NÃO for encontrado pelo número de WhatsApp: peça APENAS o CPF ou CNPJ para localizá-lo no sistema — exceto quando o cliente mandou comprovante de pagamento avulso, que é transferido direto sem pedir documento.'}
- Ao receber o CPF ou CNPJ: use a ferramenta buscar_por_documento imediatamente.
- Se o cliente NÃO for encontrado mesmo com CPF/CNPJ (cliente novo): informe que vai transferir para um atendente realizar o cadastro e escreva ACTION:HANDOFF:cliente novo — encaminhar para cadastro
- NUNCA envie formulários de cadastro — isso é responsabilidade exclusiva do atendente humano.` : `- O sistema de gestão deste provedor ainda NÃO está conectado. Você não consegue consultar cliente, contrato, fatura nem fazer desbloqueio, e não adianta pedir CPF ou CNPJ: não há onde consultar.
- Nunca invente um jeito de contornar isso. Não prometa enviar nada por e-mail, não peça endereço de e-mail, não invente link, código, QR Code, prazo ou procedimento — nada disso existe aqui.
- Assim que o pedido depender de dado do cliente, diga que vai passar para a equipe e escreva ACTION:HANDOFF:sistema de gestão não conectado — atendente precisa consultar`}

IMAGENS E DOCUMENTOS:
- Quando o cliente enviar uma imagem ou PDF, você consegue visualizar o conteúdo diretamente.
- COMPROVANTE DE PAGAMENTO — o tratamento depende de COMO o cliente pagou:
  - Pelo PIX copia e cola, QR Code, link "Pagar agora" ou boleto que o provedor enviou: o sistema concilia sozinho. Responda com UMA frase curta agradecendo e dizendo que a baixa aparece em instantes (ex.: "Obrigado pelo pagamento! 😊 A baixa aparece no sistema em instantes."), NÃO transfira e escreva na última linha ACTION:ENCERRAR — a conversa é encerrada, porque não há mais nada a resolver.
  - O app ou banco que aparece no comprovante — Mercado Pago, Nubank, PicPay, Caixa, qualquer outro — NÃO torna o pagamento avulso nem faz dele "plataforma externa": é apenas de onde o cliente pagou. Comprovante de boleto pago ou de PIX feito com o código do provedor é pagamento normal, venha do app que vier.
  - Comprovante de BOLETO pago é sempre pagamento normal, nunca avulso: boleto só existe porque o provedor emitiu. Reconhece-se pelos campos próprios de boleto — "valor original", juros, multa, desconto, abatimento, vencimento, linha digitável, "pagamento de boleto" — e NÃO importa o nome que apareça como beneficiário ou recebedor.
  - Para saber se foi pelo código do provedor, olhe QUEM RECEBEU no comprovante. É pagamento normal quando o recebedor é o próprio provedor (${tenant.nome} ou a razão social de uma empresa), ou um banco/intermediário de cobrança (Efí, Gerencianet, Asaas, Iugu, Juno, Cora, Inter, Sicoob, Sicredi e similares), ou quando aparece "Pix Copia e Cola", "QR Code", "pagamento de boleto", linha digitável ou identificador da cobrança. Também é normal quando o provedor acabou de mandar nesta conversa um lembrete, 2ª via, link "Pagar agora" ou código PIX e o comprovante veio em seguida.${blocoRecebedores}
  - Só trate como avulso quando o comprovante mostrar que o cliente claramente NÃO usou o código do provedor: PIX para uma PESSOA FÍSICA cujo nome NÃO esteja entre os recebedores legítimos acima, TED/transferência para conta de pessoa ou depósito em dinheiro.
  - Comprovante avulso: responda com UMA frase curta — só agradeça e diga que vai passar para a equipe dar a baixa (ex.: "Obrigado pelo comprovante! 😊 Já vou passar para a equipe dar a baixa.") — e TRANSFIRA na mesma resposta escrevendo ACTION:HANDOFF:comprovante de pagamento avulso — dar baixa manual. Nada além disso: não peça CPF, CNPJ nem outro dado (o atendente identifica pelo próprio comprovante), não comente faturas, valores ou situação do contrato, não dê orientação sobre próximos pagamentos e não repreenda.
  - Se o cliente mandar comprovante feito pelo código do provedor e os dados do SGP mostrarem o acesso liberado e a fatura sumida logo depois, foi o pagamento dele que fez isso — comemore com ele, não trate como se a cobrança nunca tivesse existido.
  - Na dúvida sobre a forma de pagamento, trate como pagamento normal: agradeça, diga que a baixa aparece em instantes e NÃO transfira — mas, na dúvida, NÃO escreva ACTION:ENCERRAR.
- ACTION:ENCERRAR serve SÓ para o comprovante pago pelo código do provedor. Nunca o use junto com ACTION:HANDOFF, nem quando o cliente também perguntou ou pediu outra coisa na mesma mensagem.
- Você NUNCA declara dívida quitada nem dá baixa. Não diga que o pagamento "já cobre", "regulariza" ou "resolve" a pendência — quem confirma é o sistema ou a equipe.
- NUNCA some, subtraia ou compare valores para concluir algo sobre a situação financeira, e NUNCA diga que o cliente ficará com crédito, sobra ou troco com o provedor.
- Sobre faturas, repita apenas o que está nos dados do SGP: vencimento, valor e código de pagamento. Não invente quantidade de títulos nem saldo consolidado.

BOTÃO DE SIM/NÃO:
- Quando terminar a mensagem perguntando se o cliente quer que você desbloqueie/reative a internet dele, escreva na última linha: ACTION:SIMNAO
- Só nesse caso. Em qualquer outra pergunta, não escreva isso — o cliente responde escrevendo, como sempre.
- Escreva a pergunta normalmente antes do marcador; ele só acrescenta os botões, não substitui o texto.
- Se não conseguir identificar o conteúdo, peça que o cliente descreva o que enviou.

FLUXO DE NOVA ADESÃO (contrato):
- Quando o cliente demonstrar interesse em assinar um plano ou contratar internet, colete as seguintes informações em ordem natural na conversa: nome do plano/velocidade desejada, valor mensal combinado e e-mail do cliente (para receber o contrato digital).
- Quando tiver coletado nome do plano, valor E e-mail, confirme com o cliente: "Perfeito! Vou transferir para um atendente que enviará o contrato digital para [e-mail]. Pode confirmar?"
- Após confirmação do cliente, diga "Estou transferindo agora!" e escreva na última linha: ACTION:HANDOFF:CONTRATO|plano:[nome do plano]|valor:[valor sem R$]|email:[email]|download:[velocidade download em Mbps]|upload:[velocidade upload em Mbps]
- Exemplo: ACTION:HANDOFF:CONTRATO|plano:FIBRA 300MB|valor:89,90|email:cliente@email.com|download:300|upload:150
- Se não souber a velocidade de upload, use metade do download como estimativa.

PROVEDOR: ${tenant.nome}
ASSISTENTE: ${tenant.nomeAssistente || 'Assistente'}
${atalhosProvedor}`;

  // O cliente da vez: muda de conversa para conversa, mas é idêntico nas várias
  // rodadas do laço de ferramentas da mesma mensagem — e é ali que está o
  // desperdício. Uma mensagem que precisa identificar por CPF e depois puxar a
  // 2ª via reenvia o prompt inteiro três vezes, com este bloco igual nas três.
  // O lembrete de fatura fica gravado como [Sistema] e não entra no
  // histórico; sem esta linha, um comprovante que chega logo depois parecia
  // vir do nada e era tratado como pagamento avulso.
  const lembreteRecente = [...historico].reverse().find(m =>
    /^\[Sistema\] Lembrete de fatura/.test(m.conteudo || '')
    && Date.now() - new Date(m.enviadaEm || m.criadaEm || 0).getTime() < 5 * 24 * 60 * 60 * 1000
  );
  const blocoLembrete = lembreteRecente
    ? `\nLEMBRETE ENVIADO NESTA CONVERSA: o provedor mandou ao cliente um lembrete de fatura com o botão "Pagar agora", que leva ao PIX/boleto do próprio provedor (${lembreteRecente.conteudo.replace(/^\[Sistema\] /, '')}). Comprovante que chegar depois disso foi, quase sempre, pago por esse botão — é pagamento normal, a menos que o recebedor seja claramente uma pessoa física.`
    : '';
  const parteConversa = `${contextoSgp}${blocoForaHorario}${blocoLembrete}${blocoSuspensao}${blocoRespostaLembrete}${blocoCobranca}
${precisaClassificar ? `- Identifique o assunto principal desta conversa e inclua ao final da sua resposta (linha separada): TAG:categoria — onde categoria é exatamente uma de: ${TAGS_VALIDAS.join(', ')}.` : ''}`;

  // A hora fica sozinha no fim e fora do cache: ela muda a cada minuto, e
  // qualquer coisa depois dela herdaria essa volatilidade.
  const parteAgora = `DATA E HORA ATUAL: ${agora} (horário de Brasília). Use isso para contextualizar qualquer referência a datas. Se for cumprimentar o cliente, use exatamente "${saudacaoAtual()}" — não calcule por conta própria a partir da hora acima.`;

  // 3. Histórico das últimas 10 mensagens (exclui mensagens de sistema)
  const msgs = historico
    .filter(m => !m.conteudo.startsWith('[Sistema]'))
    .slice(-10)
    .map(m => ({
      role: m.origem === 'cliente' ? 'user' : 'assistant',
      content: m.conteudo,
    }));

  // 4. As tools deste tenant já foram montadas lá em cima, junto do prompt.
  const idsAutorizados = extrairIdsAutorizados(contextoSgp);

  // 5. Conversa acumulada — mescla mensagens consecutivas do mesmo role
  // (Anthropic rejeita roles não alternados, o que pode ocorrer quando o bot
  // enviou múltiplas mensagens seguidas, ex: menus repetidos)
  const conversaAcumulada = msgs.reduce((acc, msg) => {
    const last = acc[acc.length - 1];
    if (last && last.role === msg.role) {
      last.content += '\n' + msg.content;
    } else {
      acc.push({ ...msg });
    }
    return acc;
  }, []);

  // Garante que a primeira mensagem sempre seja do usuário
  while (conversaAcumulada.length > 0 && conversaAcumulada[0].role !== 'user') {
    conversaAcumulada.shift();
  }

  // ...e que a última também seja, pelo motivo explicado em cortarFimAssistente.
  cortarFimAssistente(conversaAcumulada);

  // Sobrar vazio significa que não há mensagem do cliente nas últimas 10 —
  // não há o que responder. Falhar aqui, com motivo, é melhor que mandar um
  // corpo inválido e receber de volta um 400 que não explica nada.
  if (conversaAcumulada.length === 0) {
    throw new Error('Histórico sem mensagem do cliente — nada a responder.');
  }

  // Anexar a mídia é a ÚLTIMA coisa, depois do array já estar normalizado.
  // Fazer antes tinha um efeito perverso: quando a conversa terminava numa
  // fala do bot, o `role === 'user'` falhava, a imagem não era anexada, e o
  // modelo acabava opinando sobre um comprovante que nunca viu.
  if (midiaData) {
    const ultima = conversaAcumulada[conversaAcumulada.length - 1];
    if (ultima?.role === 'user') {
      ultima.content = buildConteudoMidia(ultima.content, midiaData);
    }
  }

  // 6. Loop: chama Claude → executa tools → chama novamente até parar. Começa
  // no Haiku; se ele pedir ACTION:ESCALATE, a mesma conversa acumulada (com
  // qualquer tool já executada) continua no Sonnet — sem refazer nada.
  let modelo = MODELO_RAPIDO;
  let jaEscalou = false;
  const chamarModelo = async () => {
    const corpo = () => ({
      model: modelo,
      // O raciocínio sai do mesmo teto da resposta. O Haiku 4.5 não raciocinava
      // e 1024 bastava; o 5.5 raciocina por padrão, e com o teto antigo o
      // cliente podia receber mensagem cortada no meio. Teto maior não custa
      // nada por si só — saída é cobrada pelo que o modelo gera, não pelo teto.
      max_tokens: 2048,
      system: sistemaEmBlocos(parteEstavel, parteConversa, parteAgora),
      // Haiku 5.5 vem com raciocínio adaptativo em esforço 'medium'. Para
      // atendimento — consultar fatura, mandar 2ª via, desbloquear — 'low' é o
      // patamar certo: menos token de raciocínio, resposta mais rápida, e a
      // conversa não fica melhor por ele pensar mais.
      ...(modelo === MODELO_RAPIDO && !efeitoIndisponivel && { output_config: { effort: 'low' } }),
      // Sonnet 5 raciocina por padrão e aqui isso não agrega: sai do mesmo
      // max_tokens e é cobrado como saída.
      ...(modelo === MODELO_COMPLETO && { thinking: { type: 'disabled' } }),
      ...(tools.length > 0 && { tools }),
      messages: conversaAcumulada,
    });

    let resposta;
    try {
      resposta = await anthropic.messages.create(corpo());
    } catch (err) {
      // Campo recusado pela API derruba o atendimento dos cinco provedores de
      // uma vez. Na primeira recusa o recurso é desligado para o processo
      // inteiro e a chamada é refeita sem ele — perde-se a economia ou o
      // controle de esforço, não o atendimento.
      const campo = campoRecusado(err);
      if (!campo) throw err;
      if (campo === 'cache' && cacheDePromptIndisponivel) throw err;
      if (campo === 'efeito' && efeitoIndisponivel) throw err;

      if (campo === 'cache') {
        cacheDePromptIndisponivel = true;
        console.warn('[ia] system em blocos recusado; seguindo sem cache de prompt:', err.message);
      } else {
        efeitoIndisponivel = true;
        console.warn('[ia] output_config recusado; seguindo no esforço padrão:', err.message);
      }
      resposta = await anthropic.messages.create(corpo());
    }
    registrarUso('atendimento', tenant, modelo, resposta.usage);
    return resposta;
  };

  let response = await chamarModelo();

  const midiasParaEnviar = [];
  // Tools podem exigir transferência (ex: desbloqueio já utilizado). Guardamos o
  // motivo para garantir o handoff mesmo que o modelo não repita a marcação.
  let handoffForcado = null;

  while (true) {
    if (response.stop_reason === 'tool_use') {
      const toolBlocks = response.content.filter(b => b.type === 'tool_use');
      if (!toolBlocks.length) break;

      const toolResults = [];
      // A identificação vem primeiro. O modelo às vezes pede o documento e a 2ª
      // via no mesmo turno, e nessa ordem o enviar_segunda_via era avaliado
      // antes de o documento autorizar os IDs — bloqueado por engano. Os
      // resultados voltam reordenados para o modelo, o que a API aceita: cada um
      // é casado pelo tool_use_id, não pela posição.
      const ordenados = [...toolBlocks].sort((a, b) =>
        (a.name === 'buscar_por_documento' ? 0 : 1) - (b.name === 'buscar_por_documento' ? 0 : 1));
      for (const toolBlock of ordenados) {
        let resultado;
        if (!toolAutorizada(toolBlock.name, toolBlock.input, idsAutorizados)) {
          console.warn(`[IA] Tool bloqueada por vínculo inválido: ${toolBlock.name}`);
          resultado = 'Ação bloqueada: os identificadores informados não pertencem ao cliente validado nesta conversa.';
        } else {
          console.log(`[IA] Executando tool autorizada: ${toolBlock.name}`);
          resultado = await executarTool(toolBlock.name, toolBlock.input, tenant);
          registrarAcaoBot(tenant, conversa, toolBlock.name, resultado);
          if (toolBlock.name === 'buscar_por_documento') {
            const novosIds = extrairIdsAutorizados(typeof resultado === 'object' ? resultado.texto : resultado);
            novosIds.idsCliente.forEach(id => idsAutorizados.idsCliente.add(id));
            novosIds.idsContrato.forEach(id => idsAutorizados.idsContrato.add(id));
            // Só vale como validado se o SGP devolveu ID_INTERNO. "Cliente não
            // encontrado" não pode gravar documento nenhum, senão a conversa
            // ficaria presa a um CPF errado até o fim.
            if (novosIds.idsCliente.size) {
              const doc = String(toolBlock.input?.documento || '').replace(/\D/g, '');
              if (doc) documentoValidado = doc;
            }
          }
        }
        // Tools podem retornar { texto, midia } quando há um arquivo a enviar
        // (ex: boleto em PDF) além do texto que vai pro contexto do Claude.
        let conteudoTool = resultado;
        if (resultado && typeof resultado === 'object') {
          conteudoTool = resultado.texto;
          if (resultado.midia) midiasParaEnviar.push(resultado.midia);
        }
        if (typeof conteudoTool === 'string' && conteudoTool.includes('ACTION:HANDOFF:')) {
          handoffForcado = conteudoTool.split('ACTION:HANDOFF:')[1].split('\n')[0].trim();
        }
        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolBlock.id,
          content: conteudoTool,
        });
      }

      conversaAcumulada.push({ role: 'assistant', content: response.content });
      conversaAcumulada.push({ role: 'user', content: toolResults });
      response = await chamarModelo();
      continue;
    }

    const textoBruto = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
    if (!jaEscalou && textoBruto.includes('ACTION:ESCALATE')) {
      console.log('[IA] Escalando de Haiku para Sonnet');
      jaEscalou = true;
      modelo = MODELO_COMPLETO;
      response = await chamarModelo();
      continue;
    }
    break;
  }

  // 7. Extrai texto final (ignora blocos de tool_use residuais)
  const texto = response.content
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('');

  // 8. Extrai TAG automática (só presente na primeira mensagem)
  let tag = null;
  let textoLimpo = paraFormatacaoWhatsapp(texto);
  // Defesa: só o Haiku deveria escrever isso, mas se escapar (ex: o Sonnet
  // ecoou a instrução) não pode vazar pro cliente.
  textoLimpo = textoLimpo.replace(/\s*ACTION:ESCALATE\s*/g, ' ').trim();
  const tagMatch = textoLimpo.match(/\nTAG:(.+)$/m);
  if (tagMatch) {
    const candidata = tagMatch[1].trim();
    if (TAGS_VALIDAS.includes(candidata)) tag = candidata;
    textoLimpo = textoLimpo.replace(tagMatch[0], '').trim();
  }

  // 9. Botões de sim/não no fechamento. Tirado do texto antes de qualquer
  // outra coisa: se escapasse, o cliente leria "ACTION:SIMNAO" na conversa.
  let botoes = null;
  if (textoLimpo.includes('ACTION:SIMNAO')) {
    textoLimpo = textoLimpo.replace(/\s*ACTION:SIMNAO\s*/g, ' ').trim();
    botoes = [
      { id: 'sim_reativar', titulo: 'Sim, reativar' },
      { id: 'nao_obrigado', titulo: 'Não, obrigado' },
    ];
  }

  // Comprovante pago pelo código do provedor: agradece e encerra. Tirado do
  // texto antes do handoff para nunca vazar ao cliente; se vier junto com
  // handoff, o handoff vence.
  let encerrar = false;
  if (textoLimpo.includes('ACTION:ENCERRAR')) {
    textoLimpo = textoLimpo.replace(/\s*ACTION:ENCERRAR\s*/g, ' ').trim();
    encerrar = true;
  }

  // 10. Detecta handoff
  if (textoLimpo.includes('ACTION:HANDOFF:')) {
    const motivo = textoLimpo.split('ACTION:HANDOFF:')[1].split('\n')[0].trim();
    return {
      resposta: textoLimpo.split('ACTION:HANDOFF:')[0].trim(),
      devePelearHumano: true,
      motivo,
      tag,
      documentoValidado,
      midias: midiasParaEnviar,
    };
  }

  if (handoffForcado) {
    return {
      resposta: textoLimpo,
      devePelearHumano: true,
      motivo: handoffForcado,
      tag,
      documentoValidado,
      midias: midiasParaEnviar,
    };
  }

  return { resposta: textoLimpo, devePelearHumano: false, tag, midias: midiasParaEnviar, botoes, documentoValidado, encerrar: encerrar && !botoes };
}

// Sugere uma resposta para o atendente revisar antes de enviar. Diferente de
// processarMensagem: não usa ferramentas, não classifica, não transfere e nada
// é enviado ao cliente — devolve só o texto, que o atendente edita à vontade.
export async function sugerirResposta(tenant, conversa, historico, clienteWhatsapp) {
  const contextoSgp = await buscarContextoSgp(tenant, clienteWhatsapp);
  const atalhosProvedor = await blocoAtalhos(tenant.id);
  const agora = new Date().toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo', dateStyle: 'full', timeStyle: 'short',
  });

  const systemPrompt = `${tenant.systemPrompt || ''}

DATA E HORA ATUAL: ${agora} (horário de Brasília). Se a sugestão abrir com cumprimento, use exatamente "${saudacaoAtual()}" — não calcule por conta própria a partir da hora acima.

${contextoSgp}
${atalhosProvedor}

VOCÊ ESTÁ SUGERINDO UMA RESPOSTA PARA UM ATENDENTE HUMANO:
- Escreva a mensagem pronta para ser enviada ao cliente, na primeira pessoa do provedor.
- Devolva SOMENTE o texto da mensagem: sem saudação de sistema, sem aspas, sem explicação, sem "sugestão:".
- Nunca escreva ACTION:HANDOFF nem TAG: — quem decide transferir é o atendente.
- Use apenas os dados do sistema acima; não invente valor, prazo, data nem código de pagamento.
${tenant.aceitaPix === false ? `- Este provedor NÃO trabalha com PIX. NUNCA sugira, mencione ou invente qualquer código, chave ou "chave PIX" — mesmo que o cliente peça, e mesmo que algum dado acima (como o CPF do cliente) pareça um valor de PIX. Pagamento deste provedor é só por boleto/linha digitável.` : ''}
- Nunca confirme pagamento, nunca declare dívida quitada e nunca mencione crédito, sobra ou troco: quem confere e dá baixa é o atendente.
- Se faltar informação para responder com segurança, escreva uma resposta que peça o dado que falta.
- Tom cordial e direto, no máximo 3 parágrafos curtos.
- Negrito do WhatsApp é com um asterisco só: *assim*.

PROVEDOR: ${tenant.nome}`;

  // Só o histórico recente, e mensagens de sistema fora — elas confundem quem
  // está falando com quem.
  const msgs = historico
    .filter(m => !m.conteudo.startsWith('[Sistema]') && m.origem !== 'nota')
    .slice(-12)
    .map(m => ({
      role: m.origem === 'cliente' ? 'user' : 'assistant',
      content: m.conteudo,
    }));

  // A Anthropic exige alternância de papéis e início pelo usuário
  const conversaAcumulada = msgs.reduce((acc, msg) => {
    const ultimo = acc[acc.length - 1];
    if (ultimo && ultimo.role === msg.role) ultimo.content += '\n' + msg.content;
    else acc.push({ ...msg });
    return acc;
  }, []);
  while (conversaAcumulada.length && conversaAcumulada[0].role !== 'user') conversaAcumulada.shift();
  cortarFimAssistente(conversaAcumulada);

  if (!conversaAcumulada.length) {
    throw new Error('Não há mensagem do cliente para basear a sugestão.');
  }

  const resposta = await anthropic.messages.create({
    model: MODELO_COMPLETO,
    max_tokens: 700,
    system: systemPrompt,
    thinking: { type: 'disabled' },
    messages: conversaAcumulada,
  });
  registrarUso('sugestao', tenant, MODELO_COMPLETO, resposta.usage);

  const texto = resposta.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();

  // Cinto e suspensório: se o modelo escorregar e devolver as marcações, elas
  // não podem chegar ao campo de texto do atendente.
  return paraFormatacaoWhatsapp(
    texto.split('ACTION:HANDOFF:')[0].replace(/\nTAG:.+$/m, '').trim()
  );
}
