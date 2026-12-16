import { useState, useEffect, useRef, useMemo } from 'react';
import api from '../lib/api.js';
import { useMidiaBlob } from '../hooks/useMidiaBlob.js';
import { useEquipe, indexarPorNome } from '../hooks/useEquipe.js';
import NovaConversaModal from './NovaConversaModal.jsx';
import AvatarAtendente from './AvatarAtendente.jsx';
import { useAuth } from '../hooks/useAuth.js';
import { planoTemChamado } from '../lib/planos.js';
import { usePolling } from '../hooks/usePolling.js';
import { useNotificationSound } from '../hooks/useNotificationSound.js';
import {
  Send, UserCheck, Bot, X, Loader2, Paperclip, FileText,
  ImageIcon, Mic, Search, StickyNote, ArrowRightLeft, Tag,
  Check, CheckCheck, Bold, Italic, Strikethrough, Code,
  List, ListOrdered, Plus, ArrowLeft, Video, Sparkles, Maximize2, Clock,
  MoreHorizontal, PanelRight, Play, Pause, BellRing, ChevronDown, Download, AlertTriangle, Wrench, Reply,
} from 'lucide-react';
import { format, subDays, isToday, isYesterday } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import clsx from 'clsx';

// O polling devolve JSON novo a cada 5 segundos. Sem comparar, o array trocava
// de identidade sem nada ter mudado e refazia o efeito de rolagem — que é o que
// deslizava a tela sozinha de tempos em tempos. O status entra na conta porque
// muda por fora (enviando → entregue → lida) sem alterar o tamanho da lista.
function mesmasMsgs(a, b) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((m, i) => m.id === b[i].id && m.status === b[i].status && m.erro === b[i].erro);
}

// Mensagem enviada que ainda pode ganhar tique de entregue ou lida.
const statusPodeMudar = m =>
  m.origem !== 'cliente' && m.wamid && (m.status === 'enviada' || m.status === 'entregue');

// Junta a leva incremental na lista que a tela já tem. As novas entram — ou
// substituem a versão anterior, já que o servidor reenvia os últimos 10
// segundos de propósito — e os status acompanhados são atualizados. Devolve a
// própria lista quando nada mudou, para não re-renderizar à toa.
function mesclarMsgs(atuais, { novas = [], status = [] }) {
  const porId = new Map(atuais.map(m => [m.id, m]));
  let mudou = false;
  for (const m of novas) {
    const antes = porId.get(m.id);
    if (!antes || antes.status !== m.status || antes.conteudo !== m.conteudo) {
      porId.set(m.id, m);
      mudou = true;
    }
  }
  for (const s of status) {
    const antes = porId.get(s.id);
    // O motivo precisa entrar junto: comparar só o status fazia a falha chegar
    // à tela sem a explicação, e aí "não entregue" não dizia por quê.
    if (antes && (antes.status !== s.status || (s.erro ?? null) !== (antes.erro ?? null))) {
      porId.set(s.id, { ...antes, status: s.status, erro: s.erro ?? null });
      mudou = true;
    }
  }
  if (!mudou) return atuais;
  return [...porId.values()].sort((a, b) => new Date(a.enviadaEm) - new Date(b.enviadaEm));
}

// Uma definição só do que é mídia. Havia duas listas soltas, em pontos
// distantes do arquivo, e "[Documento]" faltava nas duas — o PDF do cliente
// nem chegava no balão de mídia, aparecia como texto cru na conversa. Separadas,
// elas voltam a divergir na próxima vez que surgir um tipo novo.
const PREFIXO_MIDIA = /^\[(Imagem|Arquivo|Documento|Áudio|Vídeo)\]/;

function groupMsgsByDate(msgs) {
  const result = [];
  let lastDate = null;
  for (const msg of msgs) {
    const d = new Date(msg.enviadaEm);
    const dateStr = format(d, 'yyyy-MM-dd');
    if (dateStr !== lastDate) {
      lastDate = dateStr;
      result.push({ type: 'separator', date: d, key: `sep-${dateStr}` });
    }
    result.push({ type: 'msg', msg, key: msg.id });
  }
  return result;
}

function DateSeparator({ date }) {
  const label = isToday(date) ? 'Hoje'
    : isYesterday(date) ? 'Ontem'
    : format(date, "dd 'de' MMMM 'de' yyyy", { locale: ptBR });
  return (
    <div className="flex items-center gap-3 my-4 px-2">
      <div className="flex-1 h-px bg-gray-200 dark:bg-gray-800" />
      <span className="text-[11px] text-gray-500 dark:text-gray-400 bg-gray-100 dark:bg-gray-800 px-3 py-1 rounded-full whitespace-nowrap">
        {label}
      </span>
      <div className="flex-1 h-px bg-gray-200 dark:bg-gray-800" />
    </div>
  );
}

// Um contexto de áudio para o app inteiro: o navegador limita quantos podem
// existir ao mesmo tempo, e uma conversa longa tem dezenas de áudios.
let ctxAudio = null;
function contextoAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctxAudio) ctxAudio = new AC();
  return ctxAudio;
}

const BARRAS = 40;

// Reduz a onda a poucas barras pegando o PICO de cada fatia. Média deixaria
// tudo achatado e parecido; o pico preserva o desenho da fala. Amostra de 8 em
// 8 porque o traço não muda e o custo cai junto.
function extrairPicos(buffer) {
  const dados = buffer.getChannelData(0);
  const porBarra = Math.floor(dados.length / BARRAS) || 1;
  const picos = [];
  for (let i = 0; i < BARRAS; i++) {
    const inicio = i * porBarra;
    let pico = 0;
    for (let j = 0; j < porBarra; j += 8) {
      const v = Math.abs(dados[inicio + j] || 0);
      if (v > pico) pico = v;
    }
    picos.push(pico);
  }
  const maior = Math.max(...picos, 0.01);
  return picos.map(p => p / maior);
}

const mmss = seg => {
  if (!Number.isFinite(seg) || seg < 0) return '--:--';
  const m = Math.floor(seg / 60);
  const s = Math.floor(seg % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
};

// Player próprio no lugar do <audio controls>: o controle nativo muda de cara em
// cada navegador e não cabe no balão. As barras usam currentColor, então herdam
// a cor do texto do balão e nada de cor nova entra no painel.
function PlayerAudio({ src, aoFalhar }) {
  const ref = useRef(null);
  const [tocando, setTocando] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);
  const [picos, setPicos] = useState(null);

  // Desenha a onda a partir do próprio arquivo já baixado — sem ida extra à
  // rede. Se a decodificação falhar, cai para barras planas: perde o desenho,
  // mas o áudio continua tocando.
  useEffect(() => {
    let cancelado = false;
    if (!src) return undefined;
    (async () => {
      try {
        const ctx = contextoAudio();
        if (!ctx) return;
        const dados = await (await fetch(src)).arrayBuffer();
        const buffer = await ctx.decodeAudioData(dados);
        if (cancelado) return;
        setPicos(extrairPicos(buffer));
        setDur(d => (d > 0 ? d : buffer.duration));
      } catch {
        if (!cancelado) setPicos(Array(BARRAS).fill(0.35));
      }
    })();
    return () => { cancelado = true; };
  }, [src]);

  const alternar = () => {
    const el = ref.current;
    if (!el) return;
    if (el.paused) el.play().catch(() => {});
    else el.pause();
  };

  const buscar = e => {
    const el = ref.current;
    if (!el || !dur) return;
    const r = e.currentTarget.getBoundingClientRect();
    const fracao = Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1);
    el.currentTime = fracao * dur;
    setPos(fracao * dur);
  };

  const progresso = dur > 0 ? pos / dur : 0;
  const barras = picos || Array(BARRAS).fill(0.3);

  return (
    <div className="flex items-center gap-2.5">
      <audio
        ref={ref}
        src={src}
        preload="metadata"
        onError={aoFalhar}
        onPlay={() => setTocando(true)}
        onPause={() => setTocando(false)}
        onEnded={() => { setTocando(false); setPos(0); }}
        onTimeUpdate={e => setPos(e.currentTarget.currentTime)}
        onLoadedMetadata={e => {
          // MP3 servido em stream às vezes reporta Infinity; nesse caso vale a
          // duração que veio da decodificação.
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDur(d);
        }}
        className="hidden"
      />

      <button type="button" onClick={alternar}
        aria-label={tocando ? 'Pausar áudio' : 'Reproduzir áudio'}
        className="group relative shrink-0 w-9 h-9 rounded-full flex items-center justify-center">
        <span aria-hidden="true"
          className="absolute inset-0 rounded-full bg-current opacity-10 group-hover:opacity-20 transition-opacity" />
        {tocando
          ? <Pause className="relative w-4 h-4 fill-current" />
          : <Play className="relative w-4 h-4 fill-current translate-x-[1px]" />}
      </button>

      <div role="slider" tabIndex={0} aria-label="Posição do áudio"
        aria-valuemin={0} aria-valuemax={Math.round(dur)} aria-valuenow={Math.round(pos)}
        onClick={buscar}
        className="flex-1 flex items-center gap-[2px] h-8 cursor-pointer">
        {barras.map((p, i) => (
          <span key={i}
            className={`flex-1 rounded-full bg-current transition-opacity ${
              i / BARRAS <= progresso ? 'opacity-90' : 'opacity-25'
            }`}
            style={{ height: `${Math.max(3, p * 26)}px` }}
          />
        ))}
      </div>

      <span className="shrink-0 text-[11px] tabular-nums opacity-60 w-9 text-right">
        {mmss(pos > 0 ? dur - pos : dur)}
      </span>
    </div>
  );
}

// Lembrete não é nota: nota é contexto daquela conversa, lembrete é tarefa que
// alguém precisa resolver e que some de vista se ficar só no meio do papo.
function FormLembrete({ conversa, onCriado }) {
  const { user } = useAuth();
  // Busca a equipe aqui dentro: o componente só monta quando a aba é aberta,
  // então a lista não é carregada em toda conversa que ninguém vai usar.
  const [agentes, setAgentes] = useState([]);
  useEffect(() => {
    if (!user?.tenantId) return;
    api.get(`/tenants/${user.tenantId}/agents`)
      .then(r => setAgentes(r.data.filter(a => a.ativo !== false)))
      .catch(() => {});
  }, [user?.tenantId]);

  const [texto, setTexto] = useState('');
  const [venceEm, setVenceEm] = useState('');
  const [responsavelId, setResponsavelId] = useState('');
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');

  // Atalhos de prazo: quase todo lembrete daqui é "hoje mais tarde" ou "amanhã
  // cedo", e digitar data completa para isso é atrito à toa.
  const emHoras = h => {
    const d = new Date(Date.now() + h * 3600e3);
    d.setSeconds(0, 0);
    // datetime-local espera hora local, e toISOString devolve UTC.
    const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
    setVenceEm(local.toISOString().slice(0, 16));
  };

  const salvar = async e => {
    e.preventDefault();
    if (!texto.trim() || salvando) return;
    setSalvando(true); setErro('');
    try {
      await api.post('/lembretes', {
        texto,
        conversaId: conversa.id,
        responsavelId: responsavelId || null,
        venceEm: venceEm ? new Date(venceEm).toISOString() : null,
      });
      setTexto(''); setVenceEm(''); setResponsavelId('');
      onCriado?.();
    } catch (err) {
      setErro(err.response?.data?.erro || 'Não foi possível salvar o lembrete.');
    } finally {
      setSalvando(false);
    }
  };

  return (
    <form onSubmit={salvar} className="p-3 space-y-2">
      <textarea
        value={texto}
        onChange={e => setTexto(e.target.value)}
        rows={2}
        placeholder="O que precisa ser feito? Ex: ligar para negociar as parcelas em atraso"
        className="w-full text-[15px] leading-relaxed border border-gray-200 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 rounded-xl px-3 py-2 resize-none focus:outline-none focus:ring-2 focus:ring-blue-300 focus:border-blue-300"
      />

      <div className="flex items-center gap-2 flex-wrap">
        <input type="datetime-local" value={venceEm} onChange={e => setVenceEm(e.target.value)}
          aria-label="Prazo do lembrete"
          className="text-xs border border-gray-200 dark:border-gray-700 dark:bg-gray-800 rounded-lg px-2 py-1.5 text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-1 focus:ring-blue-400" />
        <button type="button" onClick={() => emHoras(3)}
          className="text-xs text-gray-600 hover:text-blue-700 bg-gray-100 hover:bg-blue-50 dark:text-gray-300 dark:hover:text-blue-300 dark:bg-gray-800 dark:hover:bg-blue-950 px-2 py-1.5 rounded-lg transition-colors">
          Em 3h
        </button>
        <button type="button" onClick={() => emHoras(24)}
          className="text-xs text-gray-600 hover:text-blue-700 bg-gray-100 hover:bg-blue-50 dark:text-gray-300 dark:hover:text-blue-300 dark:bg-gray-800 dark:hover:bg-blue-950 px-2 py-1.5 rounded-lg transition-colors">
          Amanhã
        </button>

        <select value={responsavelId} onChange={e => setResponsavelId(e.target.value)}
          aria-label="Responsável pelo lembrete"
          className="text-xs border border-gray-200 dark:border-gray-700 rounded-lg px-2 py-1.5 text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 focus:outline-none focus:ring-1 focus:ring-blue-400">
          <option value="">Equipe toda</option>
          {agentes.map(a => <option key={a.id} value={a.id}>{a.nome}</option>)}
        </select>

        <button type="submit" disabled={!texto.trim() || salvando}
          className="ml-auto flex items-center gap-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold px-3.5 py-1.5 rounded-lg transition-colors disabled:opacity-50">
          {salvando ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BellRing className="w-3.5 h-3.5" />}
          Criar lembrete
        </button>
      </div>

      {erro && <p className="text-xs text-red-600">{erro}</p>}
      <p className="text-[11px] text-gray-500 dark:text-gray-400">
        Aparece em <strong>Lembretes</strong> no menu, para toda a equipe. Sem prazo, fica na lista sem cobrar hora.
      </p>
    </form>
  );
}

function Lightbox({ src, onFechar }) {
  useEffect(() => {
    const aoTeclar = e => { if (e.key === 'Escape') onFechar(); };
    document.addEventListener('keydown', aoTeclar);
    return () => document.removeEventListener('keydown', aoTeclar);
  }, [onFechar]);

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6"
      onClick={onFechar} role="dialog" aria-modal="true">
      <img src={src} alt="Imagem ampliada" onClick={e => e.stopPropagation()}
        className="max-w-full max-h-full object-contain rounded-lg shadow-2xl" />
      <button onClick={onFechar} aria-label="Fechar"
        className="absolute top-4 right-4 p-2 rounded-full bg-white/10 text-white hover:bg-white/25 transition-colors">
        <X className="w-5 h-5" />
      </button>
    </div>
  );
}

// Comprovante de PIX chega quase sempre em PDF. Abrir numa aba nova esbarra na
// CSP herdada pela blob:, então o visualizador vive aqui dentro, num iframe do
// próprio painel — e o botão de baixar continua ao lado para quem quiser o
// arquivo em mãos.
function VisorPdf({ src, nome, onFechar }) {
  useEffect(() => {
    const aoTeclar = e => { if (e.key === 'Escape') onFechar(); };
    document.addEventListener('keydown', aoTeclar);
    return () => document.removeEventListener('keydown', aoTeclar);
  }, [onFechar]);

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex flex-col p-4 md:p-8"
      onClick={onFechar} role="dialog" aria-modal="true">
      <div className="flex items-center justify-between gap-3 mb-3 shrink-0">
        <p className="text-sm text-white/90 truncate">{nome}</p>
        <div className="flex items-center gap-2 shrink-0">
          <a href={src} download={nome} onClick={e => e.stopPropagation()}
            className="flex items-center gap-1.5 text-xs font-medium text-white bg-white/15 hover:bg-white/25 px-3 py-1.5 rounded-lg transition-colors">
            <Download className="w-3.5 h-3.5" /> Baixar
          </a>
          <button onClick={onFechar} aria-label="Fechar"
            className="p-2 rounded-full bg-white/10 text-white hover:bg-white/25 transition-colors">
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>
      <iframe src={src} title={nome} onClick={e => e.stopPropagation()}
        className="flex-1 w-full rounded-lg bg-white shadow-2xl" />
    </div>
  );
}

function MidiaBolao({ msg, isCliente }) {
  const { conteudo, midiaUrl, conversaId } = msg;
  const { src: midiaSrc, erro: midiaErro } = useMidiaBlob(conversaId, midiaUrl);
  const [falhaPlayer, setFalhaPlayer] = useState(null);
  const [ampliada, setAmpliada] = useState(false);

  // O <audio> falha em silêncio: sem isso, um codec não suportado fica
  // indistinguível de um download que não veio.
  const aoFalhar = e => {
    const c = e.currentTarget?.error?.code;
    setFalhaPlayer(
      c === 4 ? 'formato não suportado por este navegador'
      : c === 3 ? 'falha ao decodificar o arquivo'
      : c === 2 ? 'falha de rede ao carregar'
      : 'não foi possível reproduzir'
    );
  };
  const isImagem = conteudo.startsWith('[Imagem]');
  const isAudio  = conteudo.startsWith('[Áudio]');
  const isVideo  = conteudo.startsWith('[Vídeo]');
  // Cliente manda "[Documento]", o bot manda "[Arquivo]". "Documento" não
  // estava em lugar nenhum aqui: o PDF do cliente caía no cartão sem ação
  // lá embaixo, virava texto morto e o atendente não tinha como pegar o
  // arquivo — apesar de ele estar no servidor o tempo todo.
  const isDocumento = conteudo.startsWith('[Documento]') || conteudo.startsWith('[Arquivo]');
  const nome = conteudo.replace(PREFIXO_MIDIA, '').replace(/^ /, '');
  const cor = isCliente
    ? 'bg-white border border-gray-200 text-gray-700 dark:bg-gray-800 dark:border-gray-700 dark:text-gray-200'
    : 'bg-blue-50 border border-blue-100 text-blue-800 dark:bg-blue-950 dark:border-blue-900 dark:text-blue-200';

  if (isImagem && midiaUrl) {
    // Comprovante é imagem alta e estreita. Sem teto de altura ela vira uma tira
    // que empurra a conversa inteira para fora da tela — quem precisar do
    // detalhe abre em tamanho cheio no lightbox.
    return (
      <>
        <button type="button" disabled={!midiaSrc} onClick={() => setAmpliada(true)}
          className="group relative block rounded-2xl overflow-hidden max-w-[20rem] enabled:cursor-zoom-in">
          <img
            src={midiaSrc || undefined}
            alt="Imagem"
            className="w-full max-h-80 object-cover object-top rounded-2xl"
            onError={e => { e.target.style.display = 'none'; e.target.nextSibling.style.display = 'flex'; }}
          />
          <span className="absolute top-2 right-2 p-1.5 rounded-lg bg-black/45 text-white opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
            <Maximize2 className="w-3.5 h-3.5" />
          </span>
          <div style={{ display: 'none' }} className={`items-start gap-2 rounded-2xl px-3 py-2.5 text-sm ${cor}`}>
            <ImageIcon className="w-5 h-5 shrink-0 opacity-60 mt-0.5" />
            <div className="min-w-0">
              <p className="text-xs opacity-60 mb-0.5 font-medium">Imagem</p>
              <p className="text-xs leading-relaxed">{nome}</p>
            </div>
          </div>
        </button>
        {ampliada && midiaSrc && <Lightbox src={midiaSrc} onFechar={() => setAmpliada(false)} />}
      </>
    );
  }

  if (isVideo && midiaUrl) {
    return (
      <div className="rounded-2xl overflow-hidden max-w-[20rem]">
        {midiaErro ? (
          <p className="text-xs text-red-500 p-3">Não foi possível carregar o vídeo.</p>
        ) : !midiaSrc ? (
          <p className="text-xs text-gray-500 dark:text-gray-400 p-3 flex items-center gap-1.5">
            <Loader2 className="w-3 h-3 animate-spin" /> Carregando vídeo...
          </p>
        ) : (
          <>
            <video src={midiaSrc} controls preload="metadata" onError={aoFalhar} className="w-full rounded-2xl" />
            {falhaPlayer && <p className="text-xs text-red-500 p-2">Vídeo: {falhaPlayer}.</p>}
          </>
        )}
      </div>
    );
  }

  if (isAudio && midiaUrl) {
    return (
      <div className={`rounded-2xl px-3 py-2.5 text-sm max-w-[20rem] ${cor}`}>
        <div className="flex items-center gap-1.5 mb-1.5">
          <Mic className="w-4 h-4 opacity-60 shrink-0" />
          <p className="text-xs opacity-60 font-medium">Áudio</p>
        </div>
        {/* Player só depois do arquivo em mãos: montá-lo sem fonte deixa um
            controle morto na tela, sem dizer o que houve. */}
        {midiaErro ? (
          <p className="text-xs text-red-500 py-1">Não foi possível carregar o áudio.</p>
        ) : !midiaSrc ? (
          <p className="text-xs opacity-50 py-1 flex items-center gap-1.5">
            <Loader2 className="w-3 h-3 animate-spin" /> Carregando áudio...
          </p>
        ) : (
          <>
            <PlayerAudio src={midiaSrc} aoFalhar={aoFalhar} />
            {falhaPlayer && <p className="text-xs text-red-500 mt-1">Áudio: {falhaPlayer}.</p>}
          </>
        )}
        {nome && <p className="text-xs leading-relaxed mt-1.5 opacity-80">{nome}</p>}
      </div>
    );
  }

  if (isDocumento && midiaUrl) {
    const ehPdf = /\.pdf$/i.test(nome);
    return (
      <>
        <div className={`rounded-2xl px-3 py-2.5 text-sm max-w-[20rem] ${cor}`}>
          <div className="flex items-start gap-2">
            <FileText className="w-5 h-5 shrink-0 opacity-60 mt-0.5" />
            <div className="min-w-0">
              <p className="text-xs opacity-60 mb-0.5 font-medium">
                {ehPdf ? 'PDF' : 'Documento'}
              </p>
              <p className="text-xs leading-relaxed break-words">{nome}</p>
            </div>
          </div>

          {midiaErro ? (
            <p className="text-xs text-red-500 mt-2">Não foi possível baixar o arquivo.</p>
          ) : !midiaSrc ? (
            <p className="text-xs opacity-50 mt-2 flex items-center gap-1.5">
              <Loader2 className="w-3 h-3 animate-spin" /> Carregando arquivo...
            </p>
          ) : (
            <div className="flex items-center gap-3 mt-2">
              {ehPdf && (
                <button type="button" onClick={() => setAmpliada(true)}
                  className="flex items-center gap-1 text-xs font-medium opacity-80 hover:opacity-100 underline underline-offset-2">
                  <Maximize2 className="w-3 h-3" /> Abrir
                </button>
              )}
              {/* <a download> em vez de window.open: a blob: herda a CSP do
                  painel e a navegação seria barrada, mas salvar não é
                  navegação — isto funciona em todos os navegadores. */}
              <a href={midiaSrc} download={nome}
                className="flex items-center gap-1 text-xs font-medium opacity-80 hover:opacity-100 underline underline-offset-2">
                <Download className="w-3 h-3" /> Baixar
              </a>
            </div>
          )}
        </div>
        {ampliada && midiaSrc && (
          <VisorPdf src={midiaSrc} nome={nome} onFechar={() => setAmpliada(false)} />
        )}
      </>
    );
  }

  const Icon = isImagem ? ImageIcon : isAudio ? Mic : isVideo ? Video : FileText;
  const label = isImagem ? 'Imagem enviada'
    : isAudio  ? (isCliente ? 'Áudio transcrito' : 'Áudio enviado')
    : isVideo  ? 'Vídeo enviado'
    : 'Documento enviado';
  return (
    <div className={`flex items-start gap-2 rounded-2xl px-3 py-2.5 text-sm max-w-[20rem] ${cor}`}>
      <Icon className="w-5 h-5 shrink-0 opacity-60 mt-0.5" />
      <div className="min-w-0">
        <p className="text-xs opacity-60 mb-0.5 font-medium">{label}</p>
        <p className="text-xs leading-relaxed">{nome}</p>
      </div>
    </div>
  );
}

function TypingIndicator() {
  return (
    <div className="flex justify-start mb-3">
      <div className="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-2xl rounded-tl-sm px-4 py-3 flex gap-1.5 items-center">
        <span className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
        <span className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '160ms' }} />
        <span className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: '320ms' }} />
      </div>
    </div>
  );
}

// Estado da conversa como etiqueta ao lado do número, no cabeçalho. Antes era
// uma faixa colorida de largura inteira, que gastava uma linha do chat.
const CHIP_STATUS = {
  aguardando:        ['Aguardando atendimento', 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'],
  aguardando_filial: ['Aguardando atendimento', 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'],
  humano:            ['Em atendimento', 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'],
  bot:               ['Com o bot', 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300'],
  encerrada:         ['Encerrada', 'bg-gray-200 text-gray-600 dark:bg-gray-800 dark:text-gray-300'],
};
function ChipStatus({ conversa }) {
  const info = CHIP_STATUS[conversa.status];
  if (!info) return null;
  const [rotulo, cor] = info;
  const quem = conversa.status === 'humano' && conversa.agenteNome ? ` · ${conversa.agenteNome.split(' ')[0]}` : '';
  return (
    <span className={`shrink-0 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${cor}`}>
      <span className="w-1.5 h-1.5 rounded-full bg-current" />
      {rotulo}{quem}
    </span>
  );
}

function StatusIcon({ status }) {
  // "enviando" é estado só da tela: o balão aparece antes de a API do WhatsApp
  // confirmar, para o atendente não ficar olhando o campo parado.
  if (status === 'enviando')  return <Clock className="w-3.5 h-3.5 text-gray-300 shrink-0" />;
  // Visto cinza num balão que nunca saiu é pior do que não ter visto nenhum:
  // o atendente conclui que o cliente leu e não respondeu.
  if (status === 'falhou')   return <AlertTriangle className="w-3.5 h-3.5 text-red-500 shrink-0" />;
  if (status === 'lida')     return <CheckCheck className="w-3.5 h-3.5 text-blue-500 shrink-0" />;
  if (status === 'entregue') return <CheckCheck className="w-3.5 h-3.5 text-gray-400 shrink-0" />;
  return <Check className="w-3.5 h-3.5 text-gray-400 shrink-0" />;
}

// Como a mensagem aparece dentro de uma citação. Mídia vira rótulo curto: o
// conteúdo cru traria "[Imagem] IMG_20261216_093212.jpg", que ocupa a linha
// inteira sem dizer nada a quem está lendo.
function resumoCitacao(msg) {
  const c = msg?.conteudo || '';
  if (/^\[Imagem\]/.test(c)) return '📷 Imagem';
  if (/^\[Áudio\]/.test(c))  return '🎤 Áudio';
  if (/^\[Vídeo\]/.test(c))  return '🎬 Vídeo';
  if (/^\[(Arquivo|Documento)\]/.test(c)) return `📎 ${c.replace(PREFIXO_MIDIA, '').trim() || 'Arquivo'}`;
  return c;
}

function autorDaMsg(msg, nomeCliente, nomeAssistente) {
  if (msg?.origem === 'cliente') return nomeCliente || 'Cliente';
  if (msg?.origem === 'bot') return nomeAssistente || 'Bot';
  return msg?.agenteNome || 'Atendente';
}

// O trecho citado acima da resposta, como no WhatsApp. É clicável de
// propósito: citar serve para apontar uma mensagem antiga, e quem lê quer ir
// até ela — rolar o histórico à mão para achá-la anula o ganho.
//
// `msg` nulo é citação cujo original não está na lista carregada (mensagem de
// outra conversa, ou anterior ao histórico). Mostra o espaço mesmo assim, em
// vez de apagar a citação: sumir faria a resposta parecer solta.
function Citacao({ msg, nomeCliente, nomeAssistente, onIr }) {
  if (!msg) {
    return (
      <div className="mb-2 rounded-lg border-l-4 border-gray-300 bg-black/[0.04] px-2.5 py-1.5 dark:border-gray-600 dark:bg-white/[0.06]">
        <span className="block text-xs italic text-gray-500 dark:text-gray-400">
          Mensagem citada, fora do histórico carregado
        </span>
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onIr?.(msg.wamid)}
      className="mb-2 block w-full rounded-lg border-l-4 border-blue-400 bg-black/[0.04] px-2.5 py-1.5 text-left transition-colors hover:bg-black/[0.09] dark:border-blue-500 dark:bg-white/[0.06] dark:hover:bg-white/[0.12]"
    >
      <span className="block text-xs font-semibold text-blue-600 dark:text-blue-400">
        {autorDaMsg(msg, nomeCliente, nomeAssistente)}
      </span>
      <span className="block truncate text-xs text-gray-600 dark:text-gray-300">
        {resumoCitacao(msg)}
      </span>
    </button>
  );
}

function BolaoMsg({ msg, agenteNome, nomeAssistente, equipePorNome, citada, nomeCliente, onResponder, onIrParaMsg }) {
  const isCliente = msg.origem === 'cliente';
  const isBot = msg.origem === 'bot';
  const isNota = msg.origem === 'nota';
  const isSistema = msg.conteudo.startsWith('[Sistema]');
  const isMidia = PREFIXO_MIDIA.test(msg.conteudo);

  if (isSistema) {
    return (
      <div className="flex justify-center my-2">
        <span className="bg-gray-200 text-gray-500 dark:bg-gray-800 dark:text-gray-400 text-xs px-3 py-1 rounded-full">
          {msg.conteudo.replace('[Sistema] ', '')}
        </span>
      </div>
    );
  }

  if (isNota) {
    return (
      <div className="flex justify-center my-2">
        <div className="bg-yellow-50 border border-yellow-200 dark:bg-yellow-950 dark:border-yellow-900 rounded-xl px-4 py-2 max-w-[80%]">
          <div className="flex items-center gap-1.5 mb-1">
            <StickyNote className="w-3 h-3 text-yellow-600 dark:text-yellow-400" />
            <span className="text-[10px] font-semibold text-yellow-700 dark:text-yellow-300 uppercase tracking-wide">Nota interna</span>
          </div>
          <p className="text-sm leading-relaxed text-yellow-900 dark:text-yellow-100 whitespace-pre-wrap">{msg.conteudo}</p>
          <p className="text-[10px] text-yellow-600 dark:text-yellow-400 mt-1">
            {format(new Date(msg.enviadaEm), 'HH:mm', { locale: ptBR })}
          </p>
        </div>
      </div>
    );
  }

  // Só dá para citar o que a Meta conhece pelo wamid — é esse valor que vai no
  // `context` do envio. Mensagem sem wamid (balão ainda enviando, resposta do
  // bot gravada sem ele) não ganha o botão: a citação apareceria no painel e
  // não no celular do cliente.
  const botaoResponder = onResponder && msg.wamid ? (
    <button
      type="button"
      onClick={() => onResponder(msg)}
      title="Responder a esta mensagem"
      aria-label="Responder a esta mensagem"
      className="shrink-0 rounded-full p-1.5 text-gray-400 transition-opacity hover:bg-gray-100 hover:text-gray-600 focus-visible:opacity-100 dark:hover:bg-gray-800 dark:hover:text-gray-300 md:opacity-0 md:group-hover:opacity-100"
    >
      <Reply className="w-4 h-4" />
    </button>
  ) : null;

  const citacao = msg.respondeA
    ? <Citacao msg={citada} nomeCliente={nomeCliente} nomeAssistente={nomeAssistente} onIr={onIrParaMsg} />
    : null;

  return (
    <div className={clsx('group flex mb-3 items-center gap-1', isCliente ? 'justify-start' : 'justify-end')}>
      {!isCliente && botaoResponder}
      <div data-wamid={msg.wamid || undefined} className="max-w-[85%] md:max-w-balao min-w-0">
        {!isCliente && (
          <p className="text-xs mb-1 flex items-center justify-end gap-1.5">
            {isBot
              ? <span className="text-gray-500 dark:text-gray-400">{nomeAssistente || 'Bot'}</span>
              : <>
                  <span className="font-bold text-gray-700 dark:text-gray-300">{agenteNome || 'Agente'}</span>
                  <AvatarAtendente
                    id={equipePorNome?.get(agenteNome)?.id}
                    nome={agenteNome || 'Agente'}
                    fotoVersao={equipePorNome?.get(agenteNome)?.fotoVersao}
                    tamanho={18}
                    cor="#9ca3af"
                  />
                </>
            }
          </p>
        )}
        {isMidia ? (
          <>
            {citacao}
            <MidiaBolao msg={{ ...msg, conversaId: msg.conversaId }} isCliente={isCliente} />
          </>
        ) : (
          <div className={clsx('rounded-2xl px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap', {
            'bg-white border border-gray-200 text-gray-800 rounded-tl-sm dark:bg-gray-800 dark:border-gray-700 dark:text-gray-100': isCliente,
            'bg-emerald-50 text-emerald-900 rounded-tr-sm border border-emerald-100 dark:bg-emerald-950 dark:text-emerald-100 dark:border-emerald-900': isBot,
            'bg-blue-50 text-blue-900 rounded-tr-sm border border-blue-100 dark:bg-blue-950 dark:text-blue-100 dark:border-blue-900': !isCliente && !isBot,
          })}>
            {citacao}
            {msg.conteudo}
            {/* Hora e visto dentro do balão, como no WhatsApp: a linha de
                baixo, separada, gastava uma linha por mensagem. */}
            <span className="float-right ml-3 mt-1.5 -mb-1 inline-flex items-center gap-1 text-[11px] leading-none opacity-60 select-none">
              {format(new Date(msg.enviadaEm), 'HH:mm', { locale: ptBR })}
              {!isCliente && <StatusIcon status={msg.status} />}
            </span>
          </div>
        )}
        {(isMidia || msg.status === 'falhou') && (
          <div className={clsx('flex items-center gap-1 mt-1', isCliente ? 'justify-start' : 'justify-end')}>
            {isMidia && (
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {format(new Date(msg.enviadaEm), 'HH:mm', { locale: ptBR })}
              </span>
            )}
            {isMidia && !isCliente && <StatusIcon status={msg.status} />}
            {msg.status === 'falhou' && (
              <span className="text-[10px] text-red-500">não entregue</span>
            )}
          </div>
        )}
        {/* O motivo vai na tela, não num title: quem precisa dele está
            investigando por que o cliente ficou sem resposta, e passar o mouse
            em cada balão para descobrir é o oposto de ajudar. */}
        {msg.status === 'falhou' && msg.erro && (
          <p className={clsx(
            'text-[10px] text-red-500 mt-0.5 break-words',
            isCliente ? 'text-left' : 'text-right',
          )}>
            {msg.erro}
          </p>
        )}
      </div>
      {isCliente && botaoResponder}
    </div>
  );
}

function applyVars(texto, conversa, empresa = '') {
  return texto
    .replace(/\{\{nome\}\}|\{nome\}/gi, conversa.clienteNome || '')
    .replace(/\{\{empresa\}\}|\{empresa\}/gi, empresa)
    .replace(/\{\{contrato\}\}|\{contrato\}/gi, conversa.clienteContratoId || '')
    .replace(/\{\{filial\}\}|\{filial\}/gi, conversa.clienteFilial || conversa.filialNome || '');
}

function TagsBar({ conversa, onUpdate, catalog = [], podeEditar = false }) {
  const tags = Array.isArray(conversa.tags) ? conversa.tags : [];
  const [aberto, setAberto] = useState(false);

  const removerTag = async (tag) => {
    const novo = tags.filter(t => t !== tag);
    await api.patch(`/conversations/${conversa.id}/tags`, { tags: novo });
    onUpdate();
  };

  const adicionarTag = async (nome) => {
    if (tags.includes(nome)) { setAberto(false); return; }
    await api.patch(`/conversations/${conversa.id}/tags`, { tags: [...tags, nome] });
    setAberto(false);
    onUpdate();
  };

  const disponiveis = catalog.filter(t => !tags.includes(t.nome));

  return (
    <div className="flex items-center gap-1 flex-wrap">
      {tags.map(t => {
        const catalogTag = catalog.find(c => c.nome === t);
        return (
          <span key={t}
            className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full border"
            style={catalogTag ? {
              backgroundColor: catalogTag.cor + '20',
              color: catalogTag.cor,
              borderColor: catalogTag.cor + '50',
            } : { backgroundColor: '#e0e7ff', color: '#4338ca', borderColor: '#c7d2fe' }}>
            {t}
            {podeEditar && (
              <button onClick={() => removerTag(t)} className="opacity-60 hover:opacity-100 transition-opacity">
                <X className="w-2.5 h-2.5" />
              </button>
            )}
          </span>
        );
      })}

      {podeEditar && disponiveis.length > 0 && (
        <div className="relative">
          <button onClick={() => setAberto(v => !v)}
            className="inline-flex items-center gap-0.5 text-xs text-gray-500 hover:text-blue-600 dark:text-gray-400 dark:hover:text-blue-400 px-1.5 py-0.5 rounded-full hover:bg-blue-50 dark:hover:bg-blue-950 transition-colors">
            <Plus className="w-3 h-3" /> Tag
          </button>
          {aberto && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setAberto(false)} />
              <div className="absolute top-full left-0 mt-1 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-lg z-50 min-w-44 py-1">
                {disponiveis.map(t => (
                  <button key={t.nome} onClick={() => adicionarTag(t.nome)}
                    className="w-full text-left flex items-center gap-2 px-3 py-1.5 hover:bg-gray-50 dark:hover:bg-gray-700 text-sm text-gray-700 dark:text-gray-200">
                    <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: t.cor }} />
                    {t.nome}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// Abertura de chamado no sistema do provedor, sem sair da conversa.
//
// Os assuntos vêm do SGP e não de uma lista fixa: cada provedor cadastra os
// seus, e opção que não existe lá abriria chamado no lugar errado.
function ChamadoModal({ conversa, onClose, onAberto }) {
  const [assuntos, setAssuntos] = useState([]);
  const [filiais, setFiliais] = useState([]);
  const [tecnicos, setTecnicos] = useState([]);
  const [cidadeCliente, setCidadeCliente] = useState(null);
  const [idTecnico, setIdTecnico] = useState('');
  const [suportado, setSuportado] = useState(null);
  // "Não suportado" tem duas causas diferentes e o atendente precisa saber
  // qual: o SGP do provedor não expõe chamado, ou o plano não inclui. Uma não
  // tem solução, a outra tem.
  const [motivo, setMotivo] = useState(null);
  const [idAssunto, setIdAssunto] = useState('');
  const [idFilial, setIdFilial] = useState('');
  const [mensagem, setMensagem] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState('');

  useEffect(() => {
    api.get(`/conversations/${conversa.id}/chamado/assuntos`)
      .then(r => {
        setSuportado(r.data.suportado);
        setMotivo(r.data.motivo || null);
        setAssuntos(r.data.assuntos || []);
        setFiliais(r.data.filiais || []);
        setTecnicos(r.data.tecnicos || []);
        setCidadeCliente(r.data.cidadeCliente || null);
        if (r.data.assuntos?.length === 1) setIdAssunto(r.data.assuntos[0].id);
        // Uma filial só não é escolha: já vai preenchida e o campo nem aparece.
        if (r.data.filiais?.length === 1) setIdFilial(r.data.filiais[0].id);
      })
      .catch(err => {
        setSuportado(false);
        setErro(err.response?.data?.erro || 'Não foi possível carregar os assuntos.');
      });
  }, [conversa.id]);

  // Separa os técnicos entre os que ficam na cidade do cliente e o resto.
  // Comparação normalizada porque a cidade do técnico e a do cliente saem da
  // mesma tabela do IXC, mas passam por caminhos diferentes até aqui.
  const limpar = t => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  const mesmaCidade = t => cidadeCliente && limpar(t.cidade) === limpar(cidadeCliente);

  // A divisão que importa não é por cidade, é por quem o IXC aceita. Só quem
  // está vinculado a um setor pode receber a O.S., e essa relação não vem pela
  // API — mas quem já recebeu chamado antes, provadamente está. Na Microdata
  // são 4 colaboradores cadastrados e um só com histórico: escolher qualquer
  // outro fazia a gravação do chamado ser descartada em silêncio.
  // Dentro de cada grupo, quem fica na cidade do cliente vem primeiro.
  const porCidade = (a, b) => (mesmaCidade(b) ? 1 : 0) - (mesmaCidade(a) ? 1 : 0);
  const comHistorico = tecnicos.filter(t => t.osAtribuidas > 0).sort(porCidade);
  const semHistorico = tecnicos.filter(t => !t.osAtribuidas).sort(porCidade);

  const abrir = async (e) => {
    e.preventDefault();
    setErro(''); setEnviando(true);
    try {
      const r = await api.post(`/conversations/${conversa.id}/chamado`, { idAssunto, idFilial, idTecnico, mensagem });
      alert(`Chamado aberto. Protocolo ${r.data.protocolo}.`
        + (r.data.aviso ? `

${r.data.aviso}` : ''));
      onAberto();
    } catch (err) {
      setErro(err.response?.data?.erro || 'Não foi possível abrir o chamado.');
    } finally {
      setEnviando(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
      <form onSubmit={abrir} className="w-full max-w-md bg-white dark:bg-gray-900 rounded-xl shadow-2xl p-5">
        <div className="flex items-center justify-between mb-1">
          <h3 className="font-semibold text-gray-800 dark:text-gray-100 flex items-center gap-2">
            <Wrench className="w-4 h-4 text-blue-600" /> Abrir chamado técnico
          </h3>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600">
            <X className="w-4 h-4" />
          </button>
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
          Para {conversa.clienteNome || conversa.clienteWhatsapp}, no sistema do provedor.
        </p>

        {suportado === null && <p className="text-sm text-gray-500">Carregando assuntos...</p>}

        {suportado === false && (
          <p className="text-sm text-gray-600 dark:text-gray-300">
            {motivo === 'plano'
              ? 'A abertura de chamado técnico não está disponível no seu plano. Fale com o suporte do ISPDesk para habilitar.'
              : 'O sistema deste provedor não permite abrir chamado por aqui.'}
          </p>
        )}

        {suportado && (
          <>
            <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">Assunto</label>
            <select value={idAssunto} onChange={e => setIdAssunto(e.target.value)}
              className="w-full mb-3 border border-gray-200 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 rounded-lg px-3 py-2 text-sm">
              <option value="">Escolha...</option>
              {assuntos.map(a => <option key={a.id} value={a.id}>{a.nome}</option>)}
            </select>

            {/* Só aparece quando há de fato o que escolher. Provedor de uma
                filial não precisa decidir nada, e campo com opção única é
                degrau sem motivo. */}
            {filiais.length > 1 && (
              <>
                <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">Filial</label>
                <select value={idFilial} onChange={e => setIdFilial(e.target.value)}
                  className="w-full mb-3 border border-gray-200 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 rounded-lg px-3 py-2 text-sm">
                  <option value="">Padrão do sistema</option>
                  {filiais.map(f => (
                    <option key={f.id} value={f.id}>
                      {f.nome}{f.cidade ? ` · ${f.cidade}` : ''}
                    </option>
                  ))}
                </select>
              </>
            )}

            {tecnicos.length > 0 && (
              <>
                <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">
                  Técnico <span className="text-gray-400">(opcional)</span>
                </label>
                {/* O IXC só aceita quem está vinculado ao setor da O.S., e essa
                    relação não vem pela API — não dá para filtrar o seletor com
                    certeza. O histórico é o melhor indício que existe, e se
                    ainda assim recusar, o chamado abre sem técnico. */}
                <p className="text-[11px] text-gray-400 dark:text-gray-500 mb-1">
                  Precisa estar vinculado ao setor no IXC. Se não estiver, o chamado abre sem técnico.
                </p>
                <select value={idTecnico} onChange={e => setIdTecnico(e.target.value)}
                  className="w-full mb-3 border border-gray-200 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 rounded-lg px-3 py-2 text-sm">
                  <option value="">Deixar sem técnico definido</option>
                  {comHistorico.length > 0 && (
                    <optgroup label="Já recebem chamados">
                      {comHistorico.map(t => (
                        <option key={t.id} value={t.id}>
                          {t.nome}{t.cidade ? ` · ${t.cidade}` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {semHistorico.length > 0 && (
                    <optgroup label={comHistorico.length
                      ? 'Sem histórico — o IXC pode recusar'
                      : 'Equipe'}>
                      {semHistorico.map(t => (
                        <option key={t.id} value={t.id}>
                          {t.nome}{t.cidade ? ` · ${t.cidade}` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </>
            )}

            <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">O que está acontecendo</label>
            <textarea rows={4} value={mensagem} onChange={e => setMensagem(e.target.value)}
              placeholder="Relato do cliente, com o que já foi testado..."
              className="w-full border border-gray-200 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100 rounded-lg px-3 py-2 text-sm resize-none" />
          </>
        )}

        {erro && <p className="text-xs text-red-500 mt-2">{erro}</p>}

        <div className="flex justify-end gap-2 mt-4">
          <button type="button" onClick={onClose}
            className="px-3 py-1.5 text-sm text-gray-600 dark:text-gray-300 hover:underline">Cancelar</button>
          <button type="submit" disabled={!suportado || enviando || !idAssunto || !mensagem.trim()}
            className="px-4 py-1.5 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
            {enviando ? 'Abrindo...' : 'Abrir chamado'}
          </button>
        </div>
      </form>
    </div>
  );
}

function TransferModal({ conversa, onClose, onTransferred }) {
  const [agentes, setAgentes] = useState([]);
  const [loading, setLoading] = useState(false);
  const [erro, setErro] = useState('');
  const naFila = conversa.status !== 'humano';

  useEffect(() => {
    // Rota própria das conversas: a de equipe é restrita a admin.
    api.get('/conversations/agentes')
      .then(r => setAgentes(r.data.filter(a => a.id !== conversa.agenteId)))
      .catch(() => setErro('Não foi possível carregar a equipe.'));
  }, [conversa.agenteId]);

  const transferir = async (agenteId) => {
    setLoading(true);
    setErro('');
    try {
      await api.post(`/conversations/${conversa.id}/transfer`, { agenteId });
      onTransferred();
      onClose();
    } catch (err) {
      setErro(err.response?.data?.erro || 'Não foi possível transferir.');
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center" onClick={onClose}>
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-xl w-80 p-5" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-1">
          <h3 className="font-semibold text-gray-800 dark:text-gray-100">
            {naFila ? 'Atribuir conversa' : 'Transferir conversa'}
          </h3>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-600 dark:text-gray-400 dark:hover:text-gray-200"><X className="w-4 h-4" /></button>
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
          {naFila
            ? 'O colega escolhido já fica como responsável, sem precisar assumir.'
            : 'A conversa passa para o colega escolhido.'}
        </p>
        {erro && <p className="text-xs text-red-500 mb-2">{erro}</p>}
        {agentes.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400 text-center py-4">Nenhum agente disponível</p>
        ) : (
          <div className="space-y-1 max-h-72 overflow-y-auto">
            {agentes.map(a => (
              <button key={a.id} onClick={() => transferir(a.id)} disabled={loading}
                className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-blue-50 dark:hover:bg-blue-950 disabled:opacity-50 rounded-xl transition-colors text-left">
                <div className="w-8 h-8 rounded-full bg-blue-100 dark:bg-blue-900 flex items-center justify-center text-blue-700 dark:text-blue-300 font-bold text-sm shrink-0">
                  {(a.nome || '?')[0].toUpperCase()}
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-800 dark:text-gray-100 truncate">{a.nome}</p>
                  <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                    <span className="capitalize">{a.role}</span>
                    {a.filialNome ? ` · ${a.filialNome}` : ''}
                  </p>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function ChatWindow({ conversa, onAtualizar, onVoltar, painelAberto, onTogglePainel }) {
  // Diretório da equipe, cacheado para a aba — é daqui que sai a foto ao lado
  // do nome de quem respondeu, já que a mensagem guarda só o nome.
  const equipe = useEquipe();
  const equipePorNome = useMemo(() => indexarPorNome(equipe), [equipe]);
  const { user } = useAuth();
  const [msgs, setMsgs] = useState([]);
  const [modeloAberto, setModeloAberto] = useState(false);
  const [chamadoAberto, setChamadoAberto] = useState(false);

  // A Meta conta a janela de 24h a partir da última mensagem DO CLIENTE, não da
  // última atividade da conversa. Calculado aqui com o que a tela já tem, sem
  // chamada nova — o backend valida de novo no envio; isto serve para avisar
  // antes de a pessoa digitar.
  //
  // O relógio de minuto em minuto existe porque a janela fecha pela passagem do
  // tempo, não por mensagem nova: sem ele, uma conversa aberta desde cedo
  // continuaria dizendo que dá para responder depois que já não dá.
  const [agoraMin, setAgoraMin] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setAgoraMin(Date.now()), 60000);
    return () => clearInterval(id);
  }, []);
  const janelaAberta = useMemo(() => {
    const ultimaDoCliente = [...msgs].reverse().find(m => m.origem === 'cliente');
    if (!ultimaDoCliente?.enviadaEm) return false;
    return agoraMin - new Date(ultimaDoCliente.enviadaEm).getTime() < 24 * 60 * 60 * 1000;
  }, [msgs, agoraMin]);
  // Quem é a mensagem citada de cada balão. Um índice por leva, em vez de
  // varrer a lista inteira dentro de cada balão: numa conversa de 300
  // mensagens isso era 300 varreduras por render.
  const porWamid = useMemo(() => {
    const m = new Map();
    for (const x of msgs) if (x.wamid) m.set(x.wamid, x);
    return m;
  }, [msgs]);
  const [texto, setTexto] = useState('');
  // Mensagem que o atendente escolheu citar. Guarda a mensagem inteira, e não
  // só o wamid, porque a barra acima do campo mostra autor e trecho.
  const [respondendo, setRespondendo] = useState(null);
  const [pendentes, setPendentes] = useState([]);
  const [temNovas, setTemNovas] = useState(false);
  const [carregando, setCarregando] = useState(true);
  const [falhou, setFalhou] = useState(false);
  const [menuAberto, setMenuAberto] = useState(false);
  const filaEnvioRef = useRef(Promise.resolve());
  const [enviandoArquivo, setEnviandoArquivo] = useState(false);
  const [sugerindo, setSugerindo] = useState(false);
  const [gravando, setGravando] = useState(false);
  const [tempoGravacao, setTempoGravacao] = useState(0);
  const [audioPreview, setAudioPreview] = useState(null);
  const [imagemColada, setImagemColada] = useState(null); // { arquivo, url }
  const [acao, setAcao] = useState(false);
  const mediaRecorderRef = useRef(null);
  const chunksRef = useRef([]);
  const tempoRef = useRef(null);
  const audioBlobRef = useRef(null);
  const [aba, setAba] = useState('resposta');
  const [atalhosList, setAtalhosList] = useState([]);
  const [buscaAtalho, setBuscaAtalho] = useState('');
  const [showTransfer, setShowTransfer] = useState(false);
  const [tagsCatalog, setTagsCatalog] = useState([]);
  const [tenantNome, setTenantNome] = useState('');
  const msgAreaRef = useRef(null);
  const conteudoRef = useRef(null);
  const fileRef = useRef(null);
  const textareaRef = useRef(null);
  const msgIdsRef = useRef(new Set());
  // Cópia de `msgs` para montar a próxima busca incremental sem depender do
  // fechamento do render em que o polling foi agendado.
  const msgsRef = useRef([]);
  const inicialRef = useRef(false);
  const atBottomRef = useRef(true);
  // true até a primeira leva de mensagens da conversa aberta — evita rolar
  // suavemente (e visivelmente) por todo o histórico só pra abrir no fim.
  const scrollInstantaneoRef = useRef(true);
  const rolandoRef = useRef(false);
  const destravaRef = useRef(null);
  const conversaIdRef = useRef(conversa.id);
  const tocarNotificacao = useNotificationSound();

  // A rolagem que parte do código dispara 'scroll' igual à do dedo, e uma
  // animação suave passa por posições que não são o fim. Sem a trava, o próprio
  // salto era lido como "o atendente rolou pra cima" e desgrudava a vista — daí
  // a mídia carregando depois não reencostava mais no fim.
  const checkAtBottom = () => {
    if (rolandoRef.current) return;
    const el = msgAreaRef.current;
    atBottomRef.current = !el || (el.scrollHeight - el.scrollTop - el.clientHeight < 120);
    if (atBottomRef.current) setTemNovas(false);
  };

  const carregarMsgs = () => {
    const idAlvo = conversa.id;
    // Primeira leva da conversa: o histórico inteiro. Depois, só o que chegou
    // desde a última mensagem e o status das que ainda aguardam tique — antes
    // a conversa inteira voltava a cada 5 segundos.
    const atuais = msgsRef.current;
    const incremental = inicialRef.current && atuais.length > 0;
    const params = incremental
      ? {
          depois: atuais[atuais.length - 1].enviadaEm,
          acompanhar: atuais.filter(statusPodeMudar).map(m => m.id).join(',') || undefined,
        }
      : undefined;
    return api.get(`/conversations/${idAlvo}/messages`, { params }).then(r => {
      // A resposta pode chegar depois de o atendente já ter trocado de conversa;
      // sem isto as mensagens de uma caíam na tela da outra.
      if (idAlvo !== conversaIdRef.current) return;
      const recebidas = incremental ? r.data.novas : r.data;
      if (inicialRef.current) {
        const temNovaCliente = recebidas.some(
          m => m.origem === 'cliente' && !msgIdsRef.current.has(m.id)
        );
        if (temNovaCliente) {
          tocarNotificacao();
          // Antes isto forçava a vista de volta ao fim. Quem tinha rolado pra
          // ler o histórico era arrancado dali no meio da leitura; agora só
          // avisa, e descer continua sendo decisão do atendente.
          if (!atBottomRef.current) setTemNovas(true);
        }
      }
      inicialRef.current = true;
      // A mescla acontece sobre `prev`, e não sobre `atuais`: um envio do
      // atendente pode ter entrado na lista enquanto esta busca estava no ar.
      setMsgs(prev => {
        const proxima = incremental ? mesclarMsgs(prev, r.data) : r.data;
        msgIdsRef.current = new Set(proxima.map(m => m.id));
        return mesmasMsgs(prev, proxima) ? prev : proxima;
      });
      setCarregando(false);
      setFalhou(false);
    }).catch(() => {
      // Sem isto, uma busca que falhasse deixava "Carregando a conversa..." na
      // tela para sempre — a tela mentia dizendo que ainda estava vindo.
      if (idAlvo !== conversaIdRef.current) return;
      setCarregando(false);
      setFalhou(true);
    });
  };

  useEffect(() => { msgsRef.current = msgs; }, [msgs]);

  useEffect(() => {
    conversaIdRef.current = conversa.id;
    msgsRef.current = [];
    setMsgs([]);
    // Balão otimista é da conversa em que foi digitado. Sem limpar, ele
    // aparecia na conversa seguinte como se fosse dela.
    setPendentes([]);
    // A citação é de uma mensagem desta conversa; levá-la para a próxima
    // mandaria o cliente novo ver um trecho que não é dele.
    setRespondendo(null);
    setImagemColada(atual => { if (atual) URL.revokeObjectURL(atual.url); return null; });
    setTemNovas(false);
    setCarregando(true);
    setFalhou(false);
    inicialRef.current = false;
    msgIdsRef.current = new Set();
    atBottomRef.current = true;
    scrollInstantaneoRef.current = true;
    carregarMsgs();
    setAba('resposta');
  }, [conversa.id]);

  usePolling(carregarMsgs, 5000);

  const irParaOFim = (suave) => {
    const el = msgAreaRef.current;
    if (!el) return;
    rolandoRef.current = true;
    clearTimeout(destravaRef.current);
    // scrollTo no próprio container em vez de scrollIntoView: este só mexe
    // nesta caixa, enquanto aquele podia arrastar os elementos em volta junto.
    el.scrollTo({ top: el.scrollHeight, behavior: suave ? 'smooth' : 'auto' });
    destravaRef.current = setTimeout(() => { rolandoRef.current = false; }, suave ? 600 : 100);
  };

  // `suave` só na chegada de mensagem nova. Reencostar no fim porque uma imagem
  // terminou de carregar é acompanhar o conteúdo que cresceu, não um passeio
  // pela conversa — animar isso era metade da sensação de tela andando sozinha.
  const rolarSeNoFim = (suave = false) => {
    if (!atBottomRef.current) return;
    irParaOFim(suave && !scrollInstantaneoRef.current);
  };

  useEffect(() => () => clearTimeout(destravaRef.current), []);

  useEffect(() => {
    // A troca de conversa esvazia msgs antes do fetch responder — esse
    // estado vazio também disparava este efeito e consumia a rolagem
    // instantânea nele, sobrando 'smooth' pra quando as mensagens de
    // verdade chegassem. Sem nada pra rolar, não há o que consumir.
    if (!msgs.length && !pendentes.length) return;
    rolarSeNoFim(true);
    // A bandeira se gasta só aqui. Se o ResizeObserver a gastasse, a primeira
    // leva de mensagens voltaria a entrar rolando suavemente pelo histórico.
    scrollInstantaneoRef.current = false;
  }, [msgs, pendentes]);

  // Áudio, imagem e vídeo carregam depois do texto e mudam a altura da
  // conversa sem tocar em msgs/pendentes (o próprio MidiaBolao busca e
  // decodifica por conta própria) — sem isso, uma conversa com mídia no
  // fim ficava pra trás assim que ela terminava de carregar, mesmo o
  // efeito acima já tendo rolado pro que parecia ser o fim.
  useEffect(() => {
    const el = conteudoRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => rolarSeNoFim());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Antes atBottomRef só era recalculado a cada busca (até 5s de atraso) —
  // rolar pra cima pra ler o histórico e ficar parado ali não bastava pra
  // impedir um "puxão" de volta pro fim vindo de uma mídia carregando.
  useEffect(() => {
    const el = msgAreaRef.current;
    if (!el) return;
    el.addEventListener('scroll', checkAtBottom, { passive: true });
    return () => el.removeEventListener('scroll', checkAtBottom);
  }, []);

  useEffect(() => {
    if (!user?.tenantId) return;
    api.get(`/tenants/${user.tenantId}/atalhos`).then(r => setAtalhosList(r.data)).catch(() => {});
    api.get('/tenants/me').then(r => setTenantNome(r.data?.nomeFantasia || r.data?.nome || '')).catch(() => {});
    api.get('/tenants/me/horarios').then(r => setTagsCatalog(r.data?.tagsCatalog || [])).catch(() => {});
  }, [user?.tenantId]);

  // Encerrada também pode ser respondida — enviar mensagem reabre a conversa.
  const podeAtuar = true;
  const eHumano = conversa.status === 'humano';
  // Abrir chamado é do Enterprise para cima. Esconder o botão evita o pior
  // caminho: o atendente preencher o formulário inteiro para ouvir "não".
  // O backend recusa de qualquer jeito — aqui é só cortesia.
  const temChamado = user?.role === 'superadmin' || planoTemChamado(user?.plano);

  const handleAsumir = async () => {
    setAcao(true);
    try { await api.post(`/conversations/${conversa.id}/assume`); onAtualizar(); carregarMsgs(); }
    catch (err) { alert(err.response?.data?.erro || 'Não foi possível assumir a conversa.'); }
    finally { setAcao(false); }
  };

  const handleLiberar = async () => {
    setAcao(true);
    try { await api.post(`/conversations/${conversa.id}/release`); onAtualizar(); carregarMsgs(); }
    catch (err) { alert(err.response?.data?.erro || 'Não foi possível liberar a conversa.'); }
    finally { setAcao(false); }
  };

  const handleEncerrar = async () => {
    // Encerrar dispara a pesquisa de satisfação para o cliente. Reabrir a
    // conversa depois não desfaz a mensagem que já saiu — daí a confirmação.
    if (!confirm('Encerrar este atendimento? O cliente receberá a pesquisa de satisfação.')) return;
    setMenuAberto(false);
    setAcao(true);
    try { await api.post(`/conversations/${conversa.id}/close`); onAtualizar(); carregarMsgs(); }
    catch (err) { alert(err.response?.data?.erro || 'Não foi possível encerrar a conversa.'); }
    finally { setAcao(false); }
  };

  const responderA = msg => {
    // Nota interna não passa pelo WhatsApp, então citar ali prometeria ao
    // atendente uma citação que o cliente nunca veria.
    setAba('resposta');
    setRespondendo(msg);
    textareaRef.current?.focus();
  };

  // Clicar na citação sobe até a mensagem original e a marca por um instante.
  const irParaMensagem = wamid => {
    if (!wamid) return;
    const el = msgAreaRef.current?.querySelector(`[data-wamid="${CSS.escape(wamid)}"]`);
    if (!el) return;
    // Sair do fim é decisão de quem clicou: sem isso o próximo ciclo do
    // polling puxaria a vista de volta para baixo no meio da leitura.
    atBottomRef.current = false;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('destaque-citacao');
    setTimeout(() => el.classList.remove('destaque-citacao'), 1600);
  };

  // O envio atravessa a API do WhatsApp, o que leva um par de segundos. Antes o
  // campo só limpava no fim e nada aparecia até lá, então parecia travado. Agora
  // o balão entra na hora marcado como enviando; se falhar, ele some e o texto
  // volta para o campo em vez de se perder.
  const handleEnviar = e => {
    e.preventDefault();
    const conteudo = texto.trim();
    if (!conteudo) return;

    const ehNota = aba === 'nota';
    const citando = ehNota ? null : respondendo;
    const pendente = {
      id: `pendente-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      origem: ehNota ? 'nota' : 'agente',
      conteudo,
      enviadaEm: new Date().toISOString(),
      status: 'enviando',
      agenteNome: user?.nome,
      respondeA: citando?.wamid || null,
    };

    setTexto('');
    // Nota interna não gasta a citação: ela não vai para o WhatsApp, e quem
    // anotou algo no meio do caminho continua querendo citar o mesmo balão.
    if (!ehNota) setRespondendo(null);
    setPendentes(p => [...p, pendente]);
    // Mandar mensagem é intenção de estar no fim da conversa, esteja o atendente
    // onde estiver na rolagem.
    atBottomRef.current = true;
    setTemNovas(false);

    // Serializa os envios: com o campo limpando na hora dá tempo de digitar a
    // próxima antes de a anterior voltar, e duas requisições em paralelo podem
    // chegar fora de ordem no WhatsApp.
    const idAlvo = conversa.id;
    filaEnvioRef.current = filaEnvioRef.current.then(async () => {
      try {
        const { data } = await api.post(
          `/conversations/${idAlvo}/${ehNota ? 'note' : 'send'}`,
          { texto: conteudo, respondeA: citando?.wamid || null },
        );
        // Trocar de conversa com o envio no ar não pode fazer o balão cair na
        // conversa errada; a de destino recarrega sozinha no próximo ciclo.
        if (idAlvo !== conversaIdRef.current) return;
        // A mensagem gravada volta na resposta — recarregar a conversa inteira
        // só para vê-la era uma segunda ida ao servidor por mensagem enviada.
        setMsgs(prev => (prev.some(m => m.id === data.id) ? prev : [...prev, data]));
        // Enviar pode ter assumido a conversa — atualiza cabeçalho, fila e contadores.
        if (!eHumano) onAtualizar();
      } catch (err) {
        if (idAlvo !== conversaIdRef.current) return;
        setTexto(t => t || conteudo);
        // Devolve a citação junto com o texto: reescrever a mensagem e ainda
        // ter que reachar o balão citado é o dobro do trabalho perdido.
        if (citando) setRespondendo(r => r || citando);
        alert(err.response?.data?.erro || 'Erro ao enviar mensagem. Verifique o token do WhatsApp.');
      } finally {
        setPendentes(p => p.filter(m => m.id !== pendente.id));
      }
    });
  };

  // Atendimento assistido por vídeo, enquanto a Calling API da Meta não tem
  // vídeo (só voz). Abre uma sala do Jitsi para o atendente e deixa o convite
  // no campo, sem enviar: o atendente revisa e manda pelo envio de sempre.
  // A sala tem nome aleatório porque quem tiver o link entra.
  const handleVideo = () => {
    if (texto.trim() && !confirm('Substituir o que você já escreveu pelo convite da chamada de vídeo?')) return;
    const sala = `ispdesk-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const link = `https://meet.jit.si/${sala}`;
    // No celular o Jitsi para numa tela pedindo para instalar o app; com
    // disableDeepLinking a chamada abre direto no navegador.
    const linkCliente = `${link}#config.disableDeepLinking=true`;
    window.open(link, '_blank', 'noopener');
    setTexto(
      'Vamos fazer uma chamada de vídeo para eu ver o seu equipamento e te orientar. ' +
      'Toque no link abaixo — abre direto no navegador, não precisa instalar nada:\n\n' +
      `${linkCliente}\n\n` +
      'Quando abrir, permita o uso da câmera e do microfone — assim a gente se vê e conversa. ' +
      'Se puder, use a câmera de trás para mostrar o roteador.'
    );
    textareaRef.current?.focus();
  };

  // Preenche o campo com uma sugestão da IA. Não envia nada: o atendente lê,
  // edita e decide. Se já houver texto digitado, confirma antes de substituir.
  const handleSugerir = async () => {
    if (sugerindo) return;
    if (texto.trim() && !confirm('Substituir o que você já escreveu pela sugestão?')) return;
    setSugerindo(true);
    try {
      const { data } = await api.post(`/conversations/${conversa.id}/sugerir`);
      setTexto(data.sugestao);
      textareaRef.current?.focus();
    } catch (err) {
      alert(err.response?.data?.erro || 'Não foi possível gerar a sugestão.');
    } finally {
      setSugerindo(false);
    }
  };

  const enviarArquivo = async arquivo => {
    setEnviandoArquivo(true);
    try {
      const form = new FormData();
      form.append('arquivo', arquivo);
      // Responder com uma foto é comum ("é este o aparelho?"), então o anexo
      // leva a citação igual ao texto.
      if (respondendo?.wamid) form.append('respondeA', respondendo.wamid);
      await api.post(`/conversations/${conversa.id}/send-media`, form, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      setRespondendo(null);
      carregarMsgs();
      if (!eHumano) onAtualizar();
      return true;
    } catch (err) {
      alert(err.response?.data?.erro || 'Erro ao enviar arquivo');
      return false;
    } finally {
      setEnviandoArquivo(false);
    }
  };

  const handleEnviarArquivo = async e => {
    const arquivo = e.target.files?.[0];
    if (!arquivo) return;
    await enviarArquivo(arquivo);
    e.target.value = '';
  };

  // Print colado com Ctrl+V vira anexo, como no WhatsApp Web. Passa por uma
  // prévia em vez de sair direto: print de tela pega com facilidade coisa que
  // não era para o cliente ver, e o colar é rápido demais para perceber.
  const handleColar = e => {
    if (isNota || !janelaAberta || !podeAtuar) return;
    const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
    const imagem = item?.getAsFile();
    if (!imagem) return; // texto colado segue o caminho normal
    e.preventDefault();
    const ext = imagem.type.split('/')[1] || 'png';
    const arquivo = new File([imagem], `print-${Date.now()}.${ext}`, { type: imagem.type });
    setImagemColada(atual => {
      if (atual) URL.revokeObjectURL(atual.url);
      return { arquivo, url: URL.createObjectURL(arquivo) };
    });
  };

  const descartarImagemColada = () => {
    setImagemColada(atual => {
      if (atual) URL.revokeObjectURL(atual.url);
      return null;
    });
    textareaRef.current?.focus();
  };

  const confirmarImagemColada = async () => {
    if (!imagemColada || enviandoArquivo) return;
    if (await enviarArquivo(imagemColada.arquivo)) descartarImagemColada();
  };

  const iniciarGravacao = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Em ordem de preferência: Ogg (Firefox) e mp4 (Safari) já servem ao
      // WhatsApp; WebM (Chrome) o backend converte. O tipo real precisa ser
      // preservado — rotular tudo como Ogg fazia o áudio chegar mudo.
      const mimeType = [
        'audio/ogg;codecs=opus',
        'audio/mp4',
        'audio/webm;codecs=opus',
        'audio/webm',
      ].find(f => MediaRecorder.isTypeSupported?.(f)) || '';
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      chunksRef.current = [];
      recorder.ondataavailable = e => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        const tipoReal = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type: tipoReal });
        audioBlobRef.current = blob;
        setAudioPreview(URL.createObjectURL(blob));
      };
      recorder.start();
      mediaRecorderRef.current = recorder;
      setGravando(true);
      setTempoGravacao(0);
      tempoRef.current = setInterval(() => setTempoGravacao(t => t + 1), 1000);
    } catch {
      alert('Não foi possível acessar o microfone. Verifique as permissões do navegador.');
    }
  };

  const pararGravacao = () => {
    clearInterval(tempoRef.current);
    mediaRecorderRef.current?.stop();
    setGravando(false);
    setTempoGravacao(0);
  };

  const descartarAudio = () => {
    if (audioPreview) URL.revokeObjectURL(audioPreview);
    setAudioPreview(null);
    audioBlobRef.current = null;
  };

  const confirmarAudio = async () => {
    if (!audioBlobRef.current) return;
    setEnviandoArquivo(true);
    try {
      const blob = audioBlobRef.current;
      const base = (blob.type || '').split(';')[0].trim();
      const ext = base === 'audio/mp4' ? 'm4a' : base === 'audio/ogg' ? 'ogg' : 'webm';
      const form = new FormData();
      form.append('arquivo', blob, `audio.${ext}`);
      await api.post(`/conversations/${conversa.id}/send-media`, form, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      descartarAudio();
      carregarMsgs();
    } catch (err) {
      alert(err.response?.data?.erro || 'Erro ao enviar áudio');
    } finally {
      setEnviandoArquivo(false);
    }
  };

  const aplicarFormato = (prefixo, sufixo = prefixo) => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const sel = texto.slice(start, end);
    const novo = texto.slice(0, start) + prefixo + (sel || 'texto') + sufixo + texto.slice(end);
    setTexto(novo);
    setTimeout(() => {
      el.focus();
      const novoStart = start + prefixo.length;
      const novoEnd = novoStart + (sel || 'texto').length;
      el.setSelectionRange(novoStart, novoEnd);
    }, 0);
  };

  const aplicarLista = (tipo) => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const linhas = texto.slice(start, end || start).split('\n');
    const prefixadas = linhas.map((l, i) =>
      l ? `${tipo === 'ol' ? `${i + 1}. ` : '• '}${l}` : l
    ).join('\n');
    const novo = texto.slice(0, start) + prefixadas + texto.slice(end || start);
    setTexto(novo);
    setTimeout(() => el.focus(), 0);
  };

  const selecionarAtalho = (atalho) => {
    setTexto(applyVars(atalho.conteudo, conversa, tenantNome));
    setAba('resposta');
    setBuscaAtalho('');
  };

  const atalhosFiltrados = atalhosList.filter(a =>
    a.titulo.toLowerCase().includes(buscaAtalho.toLowerCase()) ||
    (a.atalho || '').toLowerCase().includes(buscaAtalho.toLowerCase())
  );

  const tabClass = (t) =>
    `px-3 py-2 text-sm font-medium border-b-2 transition-colors ${
      aba === t
        ? 'border-blue-600 text-blue-600 dark:text-blue-400'
        : 'border-transparent text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
    }`;

  const isNota = aba === 'nota';

  return (
    <div className="flex flex-col h-full bg-gray-50 dark:bg-gray-950 md:rounded-2xl md:border md:border-gray-200 dark:md:border-gray-800 md:shadow-sm overflow-hidden">
      {/* header */}
      <div className="bg-white dark:bg-gray-900 border-b border-gray-200 dark:border-gray-800 px-4 py-2.5 flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 min-w-0">
            {onVoltar && (
              <button onClick={onVoltar}
                className="md:hidden shrink-0 p-1 -ml-1 text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100 transition-colors">
                <ArrowLeft className="w-5 h-5" />
              </button>
            )}
            <div className="min-w-0">
              <p className="font-semibold text-gray-800 dark:text-gray-100 truncate">{conversa.clienteNome || conversa.clienteWhatsapp}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400 truncate flex items-center gap-1.5">
                <ChipStatus conversa={conversa} />
                <span className="truncate">{conversa.clienteWhatsapp}{conversa.clienteFilial ? ` · ${conversa.clienteFilial}` : ''}</span>
              </p>
            </div>
          </div>
          {/* Uma ação primária por estado; as raras vão para o menu. Antes eram
              quatro botões de peso parecido disputando o mesmo canto.
              Abrir chamado saiu do menu porque não é rara num suporte de
              provedor — fica visível, mas com peso menor que Assumir e
              Encerrar, e sem o rótulo em tela estreita. */}
          <div className="flex gap-2 items-center shrink-0">
            {podeAtuar && !eHumano && (
              <button onClick={handleAsumir} disabled={acao}
                className="flex items-center gap-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold px-3.5 py-1.5 rounded-lg shadow-sm transition-colors disabled:opacity-60">
                <UserCheck className="w-3.5 h-3.5" /> Assumir
              </button>
            )}
            {eHumano && (
              <button onClick={handleEncerrar} disabled={acao}
                className="flex items-center gap-1.5 border border-gray-200 text-gray-500 hover:border-red-300 hover:text-red-700 hover:bg-red-50 dark:border-gray-700 dark:text-gray-400 dark:hover:border-red-800 dark:hover:text-red-400 dark:hover:bg-red-950 text-xs font-medium px-3 py-1.5 rounded-lg transition-colors disabled:opacity-60">
                <X className="w-3.5 h-3.5" /> Encerrar
              </button>
            )}

            {podeAtuar && temChamado && (
              <button onClick={() => setChamadoAberto(true)} title="Abrir chamado técnico"
                className="flex items-center gap-1.5 border border-gray-200 text-gray-500 hover:border-blue-300 hover:text-blue-700 hover:bg-blue-50 dark:border-gray-700 dark:text-gray-400 dark:hover:border-blue-800 dark:hover:text-blue-400 dark:hover:bg-blue-950 text-xs font-medium px-3 py-1.5 rounded-lg transition-colors">
                <Wrench className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">Chamado</span>
              </button>
            )}

            {podeAtuar && (
              <div className="relative">
                <button onClick={() => setMenuAberto(v => !v)} title="Mais ações"
                  aria-label="Mais ações" aria-expanded={menuAberto}
                  className="p-1.5 rounded-lg text-gray-500 hover:text-gray-700 hover:bg-gray-100 dark:text-gray-400 dark:hover:text-gray-100 dark:hover:bg-gray-800 transition-colors">
                  <MoreHorizontal className="w-4 h-4" />
                </button>
                {menuAberto && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setMenuAberto(false)} />
                    <div className="absolute right-0 top-full mt-1 z-50 w-52 bg-white dark:bg-gray-800 rounded-xl shadow-lg border border-gray-200 dark:border-gray-700 py-1">
                      <button onClick={() => { setMenuAberto(false); setShowTransfer(true); }}
                        className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors">
                        <ArrowRightLeft className="w-4 h-4 text-gray-400 dark:text-gray-500" />
                        {eHumano ? 'Transferir conversa' : 'Atribuir a alguém'}
                      </button>
                      {eHumano && (
                        <button onClick={() => { setMenuAberto(false); handleLiberar(); }} disabled={acao}
                          className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-50">
                          <Bot className="w-4 h-4 text-gray-400 dark:text-gray-500" /> Liberar para o bot
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            {onTogglePainel && (
              <button onClick={onTogglePainel}
                title={painelAberto ? 'Ocultar dados do cliente' : 'Mostrar dados do cliente'}
                aria-label={painelAberto ? 'Ocultar dados do cliente' : 'Mostrar dados do cliente'}
                className={`hidden md:block p-1.5 rounded-lg transition-colors ${
                  painelAberto
                    ? 'text-blue-600 bg-blue-50 hover:bg-blue-100 dark:bg-blue-950 dark:hover:bg-blue-900'
                    : 'text-gray-500 hover:text-gray-700 hover:bg-gray-100 dark:text-gray-400 dark:hover:text-gray-200 dark:hover:bg-gray-800'
                }`}>
                <PanelRight className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Tags */}
        {((Array.isArray(conversa.tags) && conversa.tags.length > 0) || (eHumano && tagsCatalog.length > 0)) && (
          <div className="flex items-center gap-1.5">
            <Tag className="w-3 h-3 text-gray-300 dark:text-gray-600 shrink-0" />
            <TagsBar
              conversa={conversa}
              onUpdate={onAtualizar}
              catalog={tagsCatalog}
              podeEditar={eHumano}
            />
          </div>
        )}
      </div>


      {/* mensagens */}
      <div className="relative flex-1 min-h-0 flex">
        <div ref={msgAreaRef} className="flex-1 overflow-y-auto p-4">
          <div ref={conteudoRef}>
            {carregando && !msgs.length && (
              <p className="text-xs text-gray-400 dark:text-gray-500 text-center py-6">
                Carregando a conversa...
              </p>
            )}
            {falhou && !msgs.length && (
              <div className="text-center py-6">
                <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
                  Não foi possível carregar as mensagens.
                </p>
                <button type="button" onClick={() => { setCarregando(true); carregarMsgs(); }}
                  className="text-xs font-medium text-blue-600 hover:text-blue-700 dark:text-blue-400">
                  Tentar de novo
                </button>
              </div>
            )}
            {groupMsgsByDate(pendentes.length ? [...msgs, ...pendentes] : msgs).map(item =>
              item.type === 'separator'
                ? <DateSeparator key={item.key} date={item.date} />
                : <BolaoMsg
                    key={item.key}
                    msg={item.msg}
                    agenteNome={item.msg.agenteNome || user?.nome}
                    nomeAssistente={user?.nomeAssistente}
                    equipePorNome={equipePorNome}
                    citada={item.msg.respondeA ? porWamid.get(item.msg.respondeA) || null : null}
                    nomeCliente={conversa.clienteNome}
                    onResponder={responderA}
                    onIrParaMsg={irParaMensagem}
                  />
            )}
            {(() => {
              const ultima = msgs[msgs.length - 1];
              const aguardando = ultima?.origem === 'cliente'
                && conversa.status !== 'encerrada'
                && (Date.now() - new Date(ultima.enviadaEm).getTime()) < 30000;
              return aguardando ? <TypingIndicator /> : null;
            })()}
          </div>
        </div>

        {/* Chegou mensagem enquanto o atendente lia o histórico. Avisa em vez de
            arrastar a vista de volta: descer é decisão dele. */}
        {temNovas && (
          <button
            type="button"
            onClick={() => { atBottomRef.current = true; setTemNovas(false); irParaOFim(true); }}
            className="absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-1.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium px-3 py-2 shadow-lg transition-colors"
          >
            <ChevronDown className="w-3.5 h-3.5" />
            Novas mensagens
          </button>
        )}
      </div>

      {/* área de input com tabs */}
      <div className="bg-white dark:bg-gray-900 border-t border-gray-200 dark:border-gray-800">
        {/* Tabs */}
        {podeAtuar && (
          <div className="flex border-b border-gray-100 dark:border-gray-800 px-3">
            <button className={tabClass('resposta')} onClick={() => setAba('resposta')}>Resposta</button>
            <button className={tabClass('nota')} onClick={() => setAba('nota')}>
              <span className="flex items-center gap-1"><StickyNote className="w-3 h-3" /> Nota</span>
            </button>
            <button className={tabClass('lembrete')} onClick={() => setAba('lembrete')}>
              <span className="flex items-center gap-1"><BellRing className="w-3 h-3" /> Lembrete</span>
            </button>
            <button className={tabClass('atalhos')} onClick={() => setAba('atalhos')}>Atalhos</button>
          </div>
        )}

        {/* painel Atalhos */}
        {podeAtuar && aba === 'atalhos' && (
          <div className="max-h-56 flex flex-col">
            <div className="px-3 pt-2 pb-1">
              <div className="flex items-center gap-2 bg-gray-100 dark:bg-gray-800 rounded-lg px-3 py-1.5">
                <Search className="w-3.5 h-3.5 text-gray-400 dark:text-gray-500 shrink-0" />
                <input
                  autoFocus
                  type="text"
                  placeholder="Pesquisar atalhos..."
                  value={buscaAtalho}
                  onChange={e => setBuscaAtalho(e.target.value)}
                  className="flex-1 bg-transparent text-sm text-gray-700 dark:text-gray-200 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none"
                />
              </div>
            </div>
            <div className="overflow-y-auto flex-1">
              {atalhosFiltrados.length === 0 ? (
                <p className="text-xs text-gray-500 dark:text-gray-400 text-center py-4">
                  {atalhosList.length === 0 ? 'Nenhum atalho configurado' : 'Nenhum resultado'}
                </p>
              ) : (
                atalhosFiltrados.map(a => (
                  <button key={a.id} onClick={() => selecionarAtalho(a)}
                    className="w-full text-left px-4 py-2.5 hover:bg-blue-50 dark:hover:bg-blue-950 transition-colors border-b border-gray-50 dark:border-gray-800 last:border-0">
                    <div className="flex items-center gap-2">
                      {a.atalho && (
                        <span className="text-xs font-mono font-bold text-blue-600 bg-blue-50 dark:text-blue-300 dark:bg-blue-950 px-1.5 py-0.5 rounded shrink-0">
                          {a.atalho}
                        </span>
                      )}
                      <span className="text-sm font-medium text-gray-700 dark:text-gray-200 truncate">{a.titulo}</span>
                    </div>
                    <p className="text-xs text-gray-500 dark:text-gray-400 truncate mt-0.5">{a.conteudo}</p>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {/* input Resposta / Lembrete */}
        {aba === 'lembrete' && (
          <FormLembrete
            conversa={conversa}
            onCriado={() => {
              setAba('resposta');
              // A barra lateral recalcula o contador sem esperar o ciclo.
              window.dispatchEvent(new CustomEvent('ispdesk:lembretes-updated'));
            }}
          />
        )}

        {/* Fora da janela de 24h a Meta recusa texto livre. O aviso vem antes
            de digitar: na UaiFibra a atendente mandou "Boa tarde!" duas vezes
            sem ninguém receber, porque nada avisou na primeira. Nota interna
            não sai para o WhatsApp, então segue liberada. */}
        {aba === 'resposta' && !janelaAberta && (
          <div className="mx-3 mb-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2.5 dark:border-amber-800 dark:bg-amber-950">
            <p className="text-xs font-medium text-amber-900 dark:text-amber-200">
              Faz mais de 24h que {conversa.clienteNome || 'o cliente'} não escreve
            </p>
            <p className="text-[11px] text-amber-800 dark:text-amber-300 mt-0.5">
              O WhatsApp não entrega mensagem escrita agora. Para falar com ele, use um modelo
              aprovado — ou espere ele responder.
            </p>
            {/* O botão fica aqui, e não escondido noutro menu: quem lê o aviso
                é quem precisa da saída, e no mesmo segundo. */}
            <button
              type="button"
              onClick={() => setModeloAberto(true)}
              disabled={!podeAtuar}
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-amber-700 disabled:opacity-50"
            >
              <Send className="w-3 h-3" /> Enviar modelo aprovado
            </button>
          </div>
        )}

        {(aba === 'resposta' || aba === 'nota') && (
          <form onSubmit={handleEnviar}>
            <input ref={fileRef} type="file" className="hidden"
              accept="image/*,.pdf,.txt,.csv,.kml,.gpx,.doc,.docx,.xls,.xlsx,.ppt,.pptx"
              onChange={handleEnviarArquivo}
              disabled={!podeAtuar}
            />

            {/* Preview áudio gravado */}
            {!isNota && audioPreview ? (
              <div className="flex items-center gap-2 px-3 py-2">
                <div className="flex-1 flex items-center gap-2 bg-blue-50 dark:bg-blue-950 border border-blue-200 dark:border-blue-900 rounded-xl px-3 py-1.5">
                  <Mic className="w-4 h-4 text-blue-500 shrink-0" />
                  <audio src={audioPreview} controls className="h-8 flex-1 min-w-0" style={{ colorScheme: 'light' }} />
                </div>
                <button type="button" onClick={descartarAudio} title="Descartar"
                  className="text-gray-500 hover:text-red-500 dark:text-gray-400 dark:hover:text-red-400 p-1.5 transition-colors shrink-0">
                  <X className="w-5 h-5" />
                </button>
                <button type="button" onClick={confirmarAudio} disabled={enviandoArquivo}
                  className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-xl px-4 py-2 transition-colors shrink-0">
                  {enviandoArquivo ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                </button>
              </div>
            ) : !isNota && imagemColada ? (
              <div className="flex items-center gap-3 px-3 py-2">
                <div className="flex-1 flex items-center gap-3 bg-blue-50 dark:bg-blue-950 border border-blue-200 dark:border-blue-900 rounded-xl p-2 min-w-0">
                  <img src={imagemColada.url} alt="Imagem colada"
                    className="h-20 max-w-[160px] object-contain rounded-lg border border-blue-100 dark:border-blue-900 bg-white" />
                  <span className="text-sm text-blue-700 dark:text-blue-300">Enviar esta imagem para o cliente?</span>
                </div>
                <button type="button" onClick={descartarImagemColada} title="Descartar"
                  className="text-gray-500 hover:text-red-500 dark:text-gray-400 dark:hover:text-red-400 p-1.5 transition-colors shrink-0">
                  <X className="w-5 h-5" />
                </button>
                <button type="button" onClick={confirmarImagemColada} disabled={enviandoArquivo} title="Enviar imagem"
                  className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-xl px-4 py-2 transition-colors shrink-0">
                  {enviandoArquivo ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                </button>
              </div>
            ) : !isNota && gravando ? (
              <div className="flex items-center gap-2 px-3 py-2">
                <div className="flex-1 flex items-center gap-2 bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-900 rounded-xl px-4 py-2">
                  <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse shrink-0" />
                  <span className="text-sm text-red-600 font-medium">
                    Gravando {String(Math.floor(tempoGravacao / 60)).padStart(2, '0')}:{String(tempoGravacao % 60).padStart(2, '0')}
                  </span>
                </div>
                <button type="button" onClick={pararGravacao}
                  className="bg-red-500 hover:bg-red-600 text-white rounded-xl px-4 py-2 transition-colors shrink-0">
                  <Send className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <>
                {/* Barra da citação, como a do WhatsApp. Fica acima do campo
                    porque é antes de digitar que se confere o que está sendo
                    citado — depois de enviado não há como desfazer. */}
                {!isNota && respondendo && (
                  <div className="mx-3 mt-2.5 flex items-start gap-2 rounded-xl border-l-4 border-blue-400 bg-blue-50 px-3 py-2 dark:border-blue-500 dark:bg-blue-950/60">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-blue-700 dark:text-blue-300">
                        Respondendo a {autorDaMsg(respondendo, conversa.clienteNome, user?.nomeAssistente)}
                      </p>
                      <p className="truncate text-xs text-gray-600 dark:text-gray-300">
                        {resumoCitacao(respondendo)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setRespondendo(null)}
                      title="Cancelar a citação"
                      aria-label="Cancelar a citação"
                      className="shrink-0 rounded p-1 text-gray-500 transition-colors hover:text-red-500 dark:text-gray-400 dark:hover:text-red-400"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                )}
                {/* Textarea */}
                <div className={clsx('mx-3 mt-2.5 mb-1 rounded-xl border focus-within:ring-2 transition-all', isNota
                  ? 'bg-yellow-50 border-yellow-200 focus-within:ring-yellow-300 dark:bg-yellow-950 dark:border-yellow-900'
                  : 'bg-white border-gray-200 focus-within:ring-blue-300 focus-within:border-blue-300 dark:bg-gray-800 dark:border-gray-700'
                )}>
                  <textarea
                    ref={textareaRef}
                    rows={3}
                    value={texto}
                    onChange={e => setTexto(e.target.value)}
                    onPaste={handleColar}
                    // Corretor do próprio navegador (sublinhado vermelho e
                    // sugestão no botão direito). No celular, correção
                    // automática e maiúscula no início da frase.
                    spellCheck
                    lang="pt-BR"
                    autoCorrect="on"
                    autoCapitalize="sentences"
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleEnviar(e); }
                      // Esc desfaz a citação sem tirar a mão do teclado. Só
                      // quando há uma: senão engoliria o Esc de quem quer
                      // fechar outra coisa.
                      if (e.key === 'Escape' && respondendo) { e.preventDefault(); setRespondendo(null); }
                    }}
                    disabled={(!podeAtuar && !isNota) || (!isNota && !janelaAberta)}
                    placeholder={
                      isNota
                        ? 'Lembrete interno (só a equipe vê)...'
                        : !janelaAberta
                          ? 'Fora da janela de 24h — use um modelo aprovado'
                        : eHumano
                          ? 'Digite uma mensagem e pressione enter para enviar...'
                          : conversa.status === 'encerrada'
                            ? 'Digite para reabrir e responder...'
                            : 'Digite para assumir e responder...'
                    }
                    className={clsx(
                      'w-full px-3 pt-2.5 pb-1 text-[15px] leading-relaxed bg-transparent resize-none focus:outline-none placeholder-gray-400 dark:placeholder-gray-500 rounded-t-xl',
                      isNota ? 'text-yellow-900 dark:text-yellow-100' : 'text-gray-800 dark:text-gray-100'
                    )}
                  />

                  {/* Barra de formatação + ações */}
                  <div className="flex items-center justify-between px-2 pb-2 pt-1">
                    {/* Botões de formatação (só na aba Resposta) */}
                    {!isNota ? (
                      <div className="flex items-center gap-0.5">
                        {[
                          { icon: Bold,          title: 'Negrito (*)',       action: () => aplicarFormato('*') },
                          { icon: Italic,        title: 'Itálico (_)',       action: () => aplicarFormato('_') },
                          { icon: Strikethrough, title: 'Tachado (~)',       action: () => aplicarFormato('~') },
                          { icon: Code,          title: 'Código (`)',        action: () => aplicarFormato('`') },
                          { icon: ListOrdered,   title: 'Lista numerada',    action: () => aplicarLista('ol') },
                          { icon: List,          title: 'Lista com marcador',action: () => aplicarLista('ul') },
                        ].map(({ icon: Icon, title, action }) => (
                          <button key={title} type="button" onClick={action}
                            disabled={!podeAtuar}
                            title={title}
                            className="p-1.5 rounded hover:bg-gray-100 disabled:opacity-30 text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100 dark:hover:bg-gray-800 transition-colors">
                            <Icon className="w-3.5 h-3.5" />
                          </button>
                        ))}
                        {texto.length > 0 && (
                          <span className="ml-2 text-[10px] text-gray-500 dark:text-gray-400 font-mono">{texto.length}</span>
                        )}
                      </div>
                    ) : (
                      <div />
                    )}

                    {/* Ações direita */}
                    <div className="flex items-center gap-1">
                      {!isNota && (
                        <>
                          <button type="button"
                            onClick={handleSugerir}
                            disabled={!podeAtuar || sugerindo}
                            title="Gerar resposta com IA"
                            className="flex items-center gap-1 px-2 py-1.5 rounded hover:bg-blue-50 dark:hover:bg-blue-950 disabled:opacity-30 text-blue-600 dark:text-blue-400 transition-colors">
                            {sugerindo
                              ? <Loader2 className="w-4 h-4 animate-spin" />
                              : <Sparkles className="w-4 h-4" />}
                            <span className="text-xs font-medium hidden sm:inline">
                              {sugerindo ? 'Gerando...' : 'Gerar resposta'}
                            </span>
                          </button>
                          <button type="button"
                            onClick={handleVideo}
                            disabled={!podeAtuar || gravando}
                            title="Chamada de vídeo com o cliente"
                            className="p-1.5 rounded hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30 text-gray-500 hover:text-blue-600 dark:text-gray-400 dark:hover:text-blue-400 transition-colors">
                            <Video className="w-4 h-4" />
                          </button>
                          <button type="button"
                            onClick={() => fileRef.current?.click()}
                            disabled={!podeAtuar || enviandoArquivo || gravando}
                            title="Enviar arquivo"
                            className="p-1.5 rounded hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30 text-gray-500 hover:text-blue-600 dark:text-gray-400 dark:hover:text-blue-400 transition-colors">
                            {enviandoArquivo
                              ? <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
                              : <Paperclip className="w-4 h-4" />}
                          </button>
                          {!texto.trim() && podeAtuar && (
                            <button type="button" onClick={iniciarGravacao}
                              disabled={enviandoArquivo}
                              title="Gravar áudio"
                              className="p-1.5 rounded hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30 text-gray-500 hover:text-red-500 dark:text-gray-400 dark:hover:text-red-400 transition-colors">
                              <Mic className="w-4 h-4" />
                            </button>
                          )}
                        </>
                      )}
                      <button type="submit"
                        disabled={(!podeAtuar && !isNota) || !texto.trim()}
                        className={clsx(
                          'ml-1 rounded-lg px-3 py-1.5 disabled:opacity-40 text-white transition-colors shrink-0',
                          isNota ? 'bg-yellow-500 hover:bg-yellow-600' : 'bg-blue-600 hover:bg-blue-700'
                        )}>
                        <Send className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}
          </form>
        )}
      </div>

      {showTransfer && (
        <TransferModal
          conversa={conversa}
          onClose={() => setShowTransfer(false)}
          onTransferred={() => { onAtualizar(); carregarMsgs(); }}
        />
      )}

      {/* Reusa o fluxo de nova conversa com o número já preenchido: ele detecta
          a janela fechada sozinho e mostra os modelos aprovados, com os campos
          de variável. A rota reaproveita a conversa que já existe em vez de
          abrir outra, então o modelo entra nesta mesma thread. */}
      {chamadoAberto && (
        <ChamadoModal
          conversa={conversa}
          onClose={() => setChamadoAberto(false)}
          onAberto={() => { setChamadoAberto(false); carregarMsgs(); }}
        />
      )}

      {modeloAberto && (
        <NovaConversaModal
          telefoneInicial={conversa.clienteWhatsapp || ''}
          onClose={() => setModeloAberto(false)}
          onCriada={() => { setModeloAberto(false); onAtualizar(); carregarMsgs(); }}
        />
      )}
    </div>
  );
}
