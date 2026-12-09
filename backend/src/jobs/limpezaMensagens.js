import { db } from '../db/index.js';
import { mensagens, conversas, webhookLog } from '../db/schema.js';
import { and, lt, isNotNull, inArray } from 'drizzle-orm';
import { limparLinksExpirados } from '../services/faturaLink.js';
import { limparWamidsAntigos } from '../services/lembreteProblemas.js';

const DIAS_RETENCAO = 90;
const LOTE = 200;

// O webhook_log ganha uma linha por mensagem recebida e nada o apagava. Ele só
// existe para não processar duas vezes a mesma mensagem que a Meta reentrega,
// e as reentregas dela acontecem em minutos ou horas — 30 dias sobra.
const DIAS_WEBHOOK_LOG = 30;

async function limparWebhookLog() {
  const corte = new Date(Date.now() - DIAS_WEBHOOK_LOG * 24 * 60 * 60 * 1000);
  // Sem returning: na primeira vez seriam milhares de linhas trazidas de volta
  // só para contar.
  await db.delete(webhookLog).where(lt(webhookLog.recebidoEm, corte));
}

export async function executarLimpeza() {
  await limparWebhookLog().catch(e => console.error('[Limpeza] Erro no webhook_log:', e.message));
  await limparWamidsAntigos().catch(e => console.error('[Limpeza] Erro nos ids de lembrete:', e.message));

  // Páginas de pagamento vencidas. Guardar nome de cliente e código PIX pra
  // sempre não serve a ninguém: passado o prazo a página já nem abre.
  await limparLinksExpirados().catch(e => console.error('[Limpeza] Erro nos links de fatura:', e.message));

  const corte = new Date();
  corte.setDate(corte.getDate() - DIAS_RETENCAO);

  const antigas = await db
    .select({ id: conversas.id })
    .from(conversas)
    .where(and(isNotNull(conversas.encerradaEm), lt(conversas.encerradaEm, corte)));

  if (!antigas.length) {
    console.log('[Limpeza] Nenhuma conversa encerrada há mais de 90 dias');
    return { conversas: 0 };
  }

  const ids = antigas.map(c => c.id);
  for (let i = 0; i < ids.length; i += LOTE) {
    await db.delete(mensagens).where(inArray(mensagens.conversaId, ids.slice(i, i + LOTE)));
  }

  console.log(`[Limpeza] Mensagens purgadas de ${ids.length} conversa(s) com +${DIAS_RETENCAO} dias`);
  return { conversas: ids.length };
}

export function agendarLimpeza() {
  const INTERVALO = 24 * 60 * 60 * 1000;
  setTimeout(() => {
    executarLimpeza().catch(e => console.error('[Limpeza] Erro:', e.message));
    setInterval(() => {
      executarLimpeza().catch(e => console.error('[Limpeza] Erro:', e.message));
    }, INTERVALO);
  }, 2 * 60 * 1000); // 2 min após startup
  console.log('[Limpeza] Job agendado (executa 2min após startup, depois a cada 24h)');
}
