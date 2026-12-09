import { db } from '../db/index.js';
import { lembreteProblemas, lembreteWamids } from '../db/schema.js';
import { and, eq, lt, sql } from 'drizzle-orm';

// Tudo aqui é acessório ao envio: nenhuma falha deste arquivo pode impedir um
// lembrete de sair ou o webhook de responder. Por isso cada função engole o
// próprio erro e só registra no log.

export async function registrarProblema(tenantId, { documento, clienteNome, telefone, motivo }) {
  if (!documento) return;
  try {
    await db.insert(lembreteProblemas)
      .values({ tenantId, documento: String(documento), clienteNome, telefone, motivo })
      .onConflictDoUpdate({
        target: [lembreteProblemas.tenantId, lembreteProblemas.documento],
        set: { clienteNome, telefone, motivo, atualizadoEm: sql`now()` },
      });
  } catch (err) {
    console.error('[lembretes] Falha ao registrar número com problema:', err.message);
  }
}

export async function guardarWamid(tenantId, wamid, { documento, clienteNome, telefone }) {
  if (!wamid || !documento) return;
  try {
    await db.insert(lembreteWamids)
      .values({ wamid, tenantId, documento: String(documento), clienteNome, telefone })
      .onConflictDoNothing();
  } catch (err) {
    console.error('[lembretes] Falha ao guardar id do lembrete:', err.message);
  }
}

// Chamado pelo webhook de status. Só faz algo quando o id é de um lembrete.
export async function statusDoLembrete(wamid, status, motivo) {
  if (status !== 'failed' && status !== 'delivered') return;
  try {
    const [envio] = await db.select().from(lembreteWamids).where(eq(lembreteWamids.wamid, wamid)).limit(1);
    if (!envio) return;
    if (status === 'failed') {
      await registrarProblema(envio.tenantId, {
        documento: envio.documento, clienteNome: envio.clienteNome, telefone: envio.telefone,
        motivo: motivo || 'a Meta não conseguiu entregar',
      });
    } else {
      // Entregou: o número funciona, sai da lista.
      await db.delete(lembreteProblemas).where(and(
        eq(lembreteProblemas.tenantId, envio.tenantId),
        eq(lembreteProblemas.documento, envio.documento),
      ));
    }
  } catch (err) {
    console.error('[lembretes] Falha ao tratar status do lembrete:', err.message);
  }
}

export async function limparWamidsAntigos() {
  const corte = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  await db.delete(lembreteWamids).where(lt(lembreteWamids.enviadoEm, corte));
}
