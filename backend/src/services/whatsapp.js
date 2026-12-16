import { GRAPH } from '../config/meta.js';

export async function downloadMidiaBase64(wConfig, mediaId) {
  const infoRes = await fetch(`${GRAPH}/${mediaId}`, {
    headers: { Authorization: `Bearer ${wConfig.whatsappToken}` },
  });
  if (!infoRes.ok) throw new Error(`Meta media info ${infoRes.status}`);
  const { url, mime_type } = await infoRes.json();

  const mediaRes = await fetch(url, {
    headers: { Authorization: `Bearer ${wConfig.whatsappToken}` },
  });
  if (!mediaRes.ok) throw new Error(`Meta media download ${mediaRes.status}`);
  const buffer = Buffer.from(await mediaRes.arrayBuffer());

  return { base64: buffer.toString('base64'), mimeType: mime_type || 'image/jpeg' };
}

export async function renovarTokenLongoPrazo(tenant) {
  const url = `${GRAPH}/oauth/access_token?grant_type=fb_exchange_token&client_id=${process.env.META_APP_ID}&client_secret=${process.env.META_APP_SECRET}&fb_exchange_token=${tenant.whatsappToken}`;
  const res = await fetch(url);
  const data = await res.json();
  if (data.error) throw new Error(`Renovar token: ${data.error.message}`);
  return {
    accessToken: data.access_token,
    expiraEm: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null,
  };
}

export async function transcreverAudioMeta(tenant, mediaId) {
  // 1. Obtém a URL de download da Meta
  const infoRes = await fetch(`${GRAPH}/${mediaId}`, {
    headers: { Authorization: `Bearer ${tenant.whatsappToken}` },
  });
  if (!infoRes.ok) throw new Error(`Meta media info ${infoRes.status}`);
  const { url, mime_type } = await infoRes.json();

  // 2. Baixa o arquivo de áudio
  const audioRes = await fetch(url, {
    headers: { Authorization: `Bearer ${tenant.whatsappToken}` },
  });
  if (!audioRes.ok) throw new Error(`Meta media download ${audioRes.status}`);
  const buffer = Buffer.from(await audioRes.arrayBuffer());

  // 3. Transcreve com OpenAI Whisper
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime_type || 'audio/ogg' }), 'audio.ogg');
  form.append('model', 'whisper-1');
  form.append('language', 'pt');

  const whisperRes = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
  });
  if (!whisperRes.ok) {
    const err = await whisperRes.json().catch(() => ({}));
    throw new Error(`Whisper ${whisperRes.status}: ${JSON.stringify(err)}`);
  }
  const { text } = await whisperRes.json();
  return text?.trim() || null;
}

export async function baixarArquivoUrl(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download de arquivo ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const mimeType = res.headers.get('content-type') || 'application/octet-stream';
  return { buffer, mimeType };
}

export async function uploadMidia(tenant, buffer, mimeType, filename) {
  const formData = new FormData();
  formData.append('file', new Blob([buffer], { type: mimeType }), filename);
  formData.append('type', mimeType);
  formData.append('messaging_product', 'whatsapp');

  const url = `${GRAPH}/${tenant.whatsappNumberId}/media`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tenant.whatsappToken}` },
    body: formData,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Meta upload erro ${res.status}: ${JSON.stringify(err)}`);
  }
  return res.json();
}

export async function enviarMidia(tenant, para, mediaId, tipo, nome, opcoes = {}) {
  const url = `${GRAPH}/${tenant.whatsappNumberId}/messages`;
  const mediaObj = tipo === 'image'
    ? { image: { id: mediaId } }
    : tipo === 'audio'
      ? { audio: { id: mediaId } }
      : { document: { id: mediaId, filename: nome } };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tenant.whatsappToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: para,
      type: tipo,
      ...mediaObj,
      ...(opcoes.respondeA ? { context: { message_id: opcoes.respondeA } } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Meta API erro ${res.status}: ${JSON.stringify(err)}`);
  }
  return res.json();
}

// Envio de template aprovado pela Meta (mensagem iniciada pelo provedor, fora
// da janela de 24h de atendimento — ex: lembretes de vencimento de fatura).
export async function enviarTemplate(tenant, para, nomeTemplate, idioma, parametros = [], opcoes = {}) {
  const url = `${GRAPH}/${tenant.whatsappNumberId}/messages`;

  const componentes = [];
  if (parametros.length) {
    componentes.push({
      type: 'body',
      parameters: parametros.map(texto => ({ type: 'text', text: String(texto) })),
    });
  }
  // Botão de URL dinâmica. O que se manda aqui NÃO é a URL inteira: é só o
  // sufixo que entra no lugar do {{1}} da URL cadastrada no template — mandar
  // a URL completa produziria o endereço duplicado e um link quebrado.
  //
  // `index` é a posição do botão no template, contando de zero. Hoje só existe
  // um botão nos templates de lembrete, então 0 cobre todos; vira parâmetro no
  // dia em que algum template tiver dois.
  if (opcoes.sufixoBotaoUrl) {
    componentes.push({
      type: 'button',
      sub_type: 'url',
      index: String(opcoes.indiceBotao ?? 0),
      parameters: [{ type: 'text', text: String(opcoes.sufixoBotaoUrl) }],
    });
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tenant.whatsappToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: para,
      type: 'template',
      template: {
        name: nomeTemplate,
        language: { code: idioma || 'pt_BR' },
        ...(componentes.length && { components: componentes }),
      },
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Meta API erro ${res.status}: ${JSON.stringify(err)}`);
  }
  return res.json();
}

// `opcoes.respondeA` é o wamid da mensagem citada. Vai como `context`, o mesmo
// campo que o app do celular usa: o cliente vê o trecho citado acima da
// resposta, em vez de receber uma frase solta sem saber do que se trata.
export async function enviarMensagem(tenant, para, texto, opcoes = {}) {
  const url = `${GRAPH}/${tenant.whatsappNumberId}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tenant.whatsappToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: para,
      type: 'text',
      text: { body: texto },
      ...(opcoes.respondeA ? { context: { message_id: opcoes.respondeA } } : {}),
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Meta API erro ${res.status}: ${JSON.stringify(err)}`);
  }
  return res.json();
}

// Botões de resposta rápida. Só valem dentro da janela de 24h — fora dela a Meta
// exige template aprovado, mas aqui sempre é resposta a quem acabou de escrever.
//
// Limites da Meta, que quebram o envio inteiro se estourarem: no máximo 3
// botões, título de até 20 caracteres, e títulos distintos entre si. O corte é
// feito aqui em vez de confiar em quem chama, porque o erro volta como 400
// genérico e o cliente simplesmente ficaria sem resposta.
export async function enviarBotoes(tenant, para, texto, botoes) {
  const url = `${GRAPH}/${tenant.whatsappNumberId}/messages`;
  const vistos = new Set();
  const acoes = botoes
    .filter(b => b?.titulo && !vistos.has(b.titulo) && vistos.add(b.titulo))
    .slice(0, 3)
    .map(b => ({ type: 'reply', reply: { id: b.id, title: b.titulo.slice(0, 20) } }));

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tenant.whatsappToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: para,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: texto.slice(0, 1024) },
        action: { buttons: acoes },
      },
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Meta API erro ${res.status}: ${JSON.stringify(err)}`);
  }
  return res.json();
}

// O número deste provedor está em condição de receber uma varredura de
// templates? Devolve o MOTIVO quando não está, ou null quando está.
//
// Uma varredura manda centenas de mensagens pagas de uma vez. Se o número
// estiver banido, restrito ou com a qualidade no vermelho, isso vai de mal a
// pior: contra conta travada só produz falha em série, e contra número em
// observação é exatamente o comportamento que fecha a conta de vez.
//
// Em 09/12/2026 o número da Express foi banido às 11h38 e os jobs seguiram
// agendados para o dia seguinte, sem nada no código que olhasse para isso.
//
// Falha de consulta NÃO bloqueia: Graph fora do ar não pode virar motivo para
// ninguém receber lembrete. Só bloqueia o que a Meta afirmou.
export async function motivoParaNaoDisparar(tenant) {
  if (!tenant?.whatsappNumberId || !tenant?.whatsappToken) return 'número do WhatsApp não configurado';

  let dados;
  try {
    const res = await fetch(
      `${GRAPH}/${tenant.whatsappNumberId}?fields=status,quality_rating,display_phone_number`,
      { headers: { Authorization: `Bearer ${tenant.whatsappToken}` } },
    );
    dados = await res.json();
  } catch (err) {
    console.warn(`[saude] Não deu para conferir o número de ${tenant.nome}: ${err.message}`);
    return null;
  }

  if (dados?.error) {
    console.warn(`[saude] Meta recusou a consulta do número de ${tenant.nome}: ${dados.error.message}`);
    return null;
  }

  const status = String(dados.status || '').toUpperCase();
  if (status && status !== 'CONNECTED' && status !== 'FLAGGED') {
    return `o número está "${status}" na Meta`;
  }
  if (String(dados.quality_rating || '').toUpperCase() === 'RED') {
    return 'a qualidade do número está em VERMELHO na Meta';
  }
  return null;
}
