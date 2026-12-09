import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Download, Loader2, PhoneOff, Search, Check } from 'lucide-react';
import api from '../../lib/api.js';

function formatarTelefone(numero) {
  const d = String(numero || '').replace(/\D/g, '').replace(/^55/, '');
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return numero || '—';
}

function formatarDoc(doc) {
  const d = String(doc || '').replace(/\D/g, '');
  if (d.length === 11) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
  return doc;
}

// Agrupa o motivo em três tipos, para o filtro: o que o provedor faz é
// diferente em cada um (cadastrar telefone, trocar um número falso, confirmar
// com o cliente se ele tem WhatsApp).
function tipoDoMotivo(motivo = '') {
  if (/sem telefone/i.test(motivo)) return 'sem';
  if (/inválido no cadastro/i.test(motivo)) return 'falso';
  return 'whatsapp';
}
const TIPOS = {
  todos: 'Todos',
  whatsapp: 'Sem WhatsApp / recusado',
  falso: 'Número falso no cadastro',
  sem: 'Sem telefone',
};

function baixarCsv(linhas) {
  const cab = ['Cliente', 'CPF/CNPJ', 'Telefone', 'Motivo', 'Última tentativa'];
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const corpo = linhas.map(l => [
    l.clienteNome, formatarDoc(l.documento), formatarTelefone(l.telefone), l.motivo,
    l.atualizadoEm ? new Date(l.atualizadoEm).toLocaleString('pt-BR') : '',
  ].map(esc).join(';'));
  // BOM para o Excel abrir os acentos certo.
  const blob = new Blob(['\uFEFF' + [cab.map(esc).join(';'), ...corpo].join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `numeros-com-problema-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

export default function NumerosInvalidos() {
  const [linhas, setLinhas] = useState(null);
  const [erro, setErro] = useState('');
  const [tipo, setTipo] = useState('todos');
  const [busca, setBusca] = useState('');

  useEffect(() => {
    api.get('/relatorio/numeros-problema')
      .then(r => setLinhas(r.data))
      .catch(err => setErro(err.response?.data?.erro || 'Não foi possível carregar a lista.'));
  }, []);

  const contagem = useMemo(() => {
    const c = { todos: 0, whatsapp: 0, falso: 0, sem: 0 };
    for (const l of linhas || []) { c.todos++; c[tipoDoMotivo(l.motivo)]++; }
    return c;
  }, [linhas]);

  const filtradas = useMemo(() => (linhas || []).filter(l => {
    if (tipo !== 'todos' && tipoDoMotivo(l.motivo) !== tipo) return false;
    if (!busca.trim()) return true;
    const q = busca.toLowerCase();
    const digitos = busca.replace(/\D/g, '');
    return (l.clienteNome || '').toLowerCase().includes(q)
      || (digitos && ((l.documento || '').includes(digitos) || (l.telefone || '').includes(digitos)));
  }), [linhas, tipo, busca]);

  const marcarCorrigido = async (id) => {
    try {
      await api.delete(`/relatorio/numeros-problema/${id}`);
      setLinhas(ls => ls.filter(l => l.id !== id));
    } catch (err) {
      alert(err.response?.data?.erro || 'Não foi possível atualizar.');
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="p-6 md:p-8 max-w-5xl">
        <Link to="/contatos" className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100 mb-3">
          <ArrowLeft className="w-4 h-4" /> Contatos
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3 mb-5">
          <div>
            <h1 className="text-xl font-bold text-gray-800 dark:text-gray-100 flex items-center gap-2">
              <PhoneOff className="w-5 h-5 text-red-500" /> Números com problema
            </h1>
            <p className="text-gray-500 dark:text-gray-400 text-sm mt-0.5 max-w-2xl">
              Clientes que não receberam o lembrete de fatura por causa do número. Corrija o telefone no sistema de gestão;
              quando um lembrete voltar a ser entregue, o cliente sai da lista sozinho.
            </p>
          </div>
          <button onClick={() => baixarCsv(filtradas)} disabled={!filtradas.length}
            className="flex items-center gap-2 border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50 px-4 py-2 rounded-lg text-sm font-medium">
            <Download className="w-4 h-4" /> Exportar planilha
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 mb-4">
          {Object.entries(TIPOS).map(([k, rotulo]) => (
            <button key={k} onClick={() => setTipo(k)}
              className={`text-xs font-medium px-3 py-1.5 rounded-full border transition-colors ${
                tipo === k
                  ? 'bg-blue-600 border-blue-600 text-white'
                  : 'border-gray-200 text-gray-600 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800'
              }`}>
              {rotulo} <span className="opacity-70">({contagem[k]})</span>
            </button>
          ))}
          <div className="flex items-center gap-2 border border-gray-200 dark:border-gray-700 rounded-lg px-2.5 py-1.5 ml-auto w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-gray-400 shrink-0" />
            <input value={busca} onChange={e => setBusca(e.target.value)} placeholder="Nome, CPF ou telefone"
              className="flex-1 min-w-0 bg-transparent p-0 text-sm text-gray-700 dark:text-gray-200 placeholder-gray-400 outline-none border-0 focus:ring-0" />
          </div>
        </div>

        {erro && <p className="text-sm text-red-600 mb-4">{erro}</p>}

        {linhas === null && !erro ? (
          <div className="flex justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-gray-400" /></div>
        ) : filtradas.length === 0 ? (
          <div className="text-center py-16 text-sm text-gray-500 dark:text-gray-400 bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-800">
            {linhas?.length
              ? 'Nenhum cliente neste filtro.'
              : 'Nenhum número com problema registrado. A lista vai sendo preenchida conforme os lembretes de fatura são enviados.'}
          </div>
        ) : (
          <div className="bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-800 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-800">
                  <th className="px-4 py-2.5 font-semibold">Cliente</th>
                  <th className="px-4 py-2.5 font-semibold">CPF/CNPJ</th>
                  <th className="px-4 py-2.5 font-semibold">Telefone</th>
                  <th className="px-4 py-2.5 font-semibold">Motivo</th>
                  <th className="px-4 py-2.5 font-semibold">Quando</th>
                  <th className="px-2 py-2.5" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {filtradas.map(l => (
                  <tr key={l.id} className="text-gray-700 dark:text-gray-200">
                    <td className="px-4 py-2.5 font-medium">{l.clienteNome || '—'}</td>
                    <td className="px-4 py-2.5 tabular-nums whitespace-nowrap">{formatarDoc(l.documento)}</td>
                    <td className="px-4 py-2.5 tabular-nums whitespace-nowrap">{formatarTelefone(l.telefone)}</td>
                    <td className="px-4 py-2.5 text-gray-500 dark:text-gray-400">{l.motivo}</td>
                    <td className="px-4 py-2.5 text-gray-500 dark:text-gray-400 whitespace-nowrap">
                      {l.atualizadoEm ? new Date(l.atualizadoEm).toLocaleDateString('pt-BR') : '—'}
                    </td>
                    <td className="px-2 py-2.5">
                      <button onClick={() => marcarCorrigido(l.id)} title="Já corrigi no cadastro"
                        className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-emerald-700 hover:bg-emerald-50 dark:hover:bg-emerald-950 dark:hover:text-emerald-300 px-2 py-1 rounded-lg whitespace-nowrap">
                        <Check className="w-3.5 h-3.5" /> Corrigido
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
