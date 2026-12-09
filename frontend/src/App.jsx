import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { useAuth } from './hooks/useAuth.js';
import Login from './pages/Login.jsx';
import Privacidade from './pages/Privacidade.jsx';
import Dashboard from './pages/superadmin/Dashboard.jsx';
import Tenants from './pages/superadmin/Tenants.jsx';
import TenantDetail from './pages/superadmin/TenantDetail.jsx';
import Cobrancas from './pages/superadmin/Cobrancas.jsx';
import Inbox from './pages/tenant/Inbox.jsx';
import Agents from './pages/tenant/Agents.jsx';
import Settings from './pages/tenant/Settings.jsx';
import Relatorio from './pages/tenant/Relatorio.jsx';
import Ponto from './pages/tenant/Ponto.jsx';
import Atalhos from './pages/tenant/Atalhos.jsx';
import Lembretes from './pages/tenant/Lembretes.jsx';
import Contatos from './pages/tenant/Contatos.jsx';
import NumerosInvalidos from './pages/tenant/NumerosInvalidos.jsx';
import Nps from './pages/tenant/Nps.jsx';
import Incidentes from './pages/tenant/Incidentes.jsx';
import Contratos from './pages/tenant/Contratos.jsx';
import Chamados from './pages/tenant/Chamados.jsx';
import Resultados from './pages/tenant/Resultados.jsx';
import Fila from './pages/campo/Fila.jsx';
import SuperAdminLayout from './components/layout/SuperAdminLayout.jsx';
import TenantLayout from './components/layout/TenantLayout.jsx';
import CampoLayout from './components/layout/CampoLayout.jsx';

function ProtectedRoute({ children, roles }) {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (roles && !roles.includes(user.role)) return <Navigate to="/" replace />;
  return children;
}

function RootRedirect() {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (user.role === 'superadmin') return <Navigate to="/admin/dashboard" replace />;
  // O técnico de campo não tem inbox. Mandá-lo para lá seria jogá-lo numa tela
  // que ele não pode abrir, e o ProtectedRoute o devolveria para cá em laço.
  if (user.role === 'tecnico') return <Navigate to="/campo" replace />;
  return <Navigate to="/inbox" replace />;
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/privacidade" element={<Privacidade />} />
        <Route path="/" element={<RootRedirect />} />

        <Route path="/admin" element={
          <ProtectedRoute roles={['superadmin']}>
            <SuperAdminLayout />
          </ProtectedRoute>
        }>
          <Route path="dashboard" element={<Dashboard />} />
          <Route path="tenants" element={<Tenants />} />
          <Route path="tenants/:id" element={<TenantDetail />} />
          <Route path="cobrancas" element={<Cobrancas />} />
        </Route>

        {/* App do técnico de campo. Admin entra também, para conseguir ver a
            tela que entregou ao time sem precisar de uma conta de técnico. */}
        <Route element={
          <ProtectedRoute roles={['tecnico', 'admin', 'superadmin']}>
            <CampoLayout />
          </ProtectedRoute>
        }>
          <Route path="/campo" element={<Fila />} />
        </Route>

        <Route element={
          <ProtectedRoute roles={['admin', 'agente']}>
            <TenantLayout />
          </ProtectedRoute>
        }>
          <Route path="/inbox" element={<Inbox />} />
          <Route path="/contatos" element={<Contatos />} />
          <Route path="/lembretes" element={<Lembretes />} />
          {/* Sem restrição de admin: quem abre e acompanha chamado é quem
              atende, e era justamente para não depender de admin que essa
              tela existe. */}
          <Route path="/chamados" element={<Chamados />} />
          <Route path="/agents" element={
            <ProtectedRoute roles={['admin']}>
              <Agents />
            </ProtectedRoute>
          } />
          <Route path="/settings" element={
            <ProtectedRoute roles={['admin']}>
              <Settings />
            </ProtectedRoute>
          } />
          <Route path="/relatorio" element={
            <ProtectedRoute roles={['admin']}>
              <Relatorio />
            </ProtectedRoute>
          } />
          <Route path="/ponto" element={
            <ProtectedRoute roles={['admin']}>
              <Ponto />
            </ProtectedRoute>
          } />
          <Route path="/atalhos" element={
            <ProtectedRoute roles={['admin']}>
              <Atalhos />
            </ProtectedRoute>
          } />
          <Route path="/nps" element={
            <ProtectedRoute roles={['admin']}>
              <Nps />
            </ProtectedRoute>
          } />
          <Route path="/incidentes" element={
            <ProtectedRoute roles={['admin']}>
              <Incidentes />
            </ProtectedRoute>
          } />
          <Route path="/contratos" element={
            <ProtectedRoute roles={['admin']}>
              <Contratos />
            </ProtectedRoute>
          } />
          <Route path="/numeros-invalidos" element={
            <ProtectedRoute roles={['admin']}>
              <NumerosInvalidos />
            </ProtectedRoute>
          } />
          <Route path="/resultados" element={
            <ProtectedRoute roles={['admin']}>
              <Resultados />
            </ProtectedRoute>
          } />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
