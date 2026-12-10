import '@/i18n';
import { Toaster } from "@/components/ui/toaster"
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClientInstance } from '@/lib/query-client'
import { BrowserRouter as Router, Route, Routes, Navigate, useLocation } from 'react-router-dom';
import PageNotFound from './lib/PageNotFound';
import { AuthProvider, useAuth } from '@/lib/AuthContext';
import UserNotRegisteredError from '@/components/UserNotRegisteredError';
import ScrollToTop from './components/ScrollToTop';
import { TabStackProvider } from '@/components/TabStackContext';
import { ThemeProvider } from '@/hooks/useTheme';
import { AnimatePresence, motion } from 'framer-motion';
// Add page imports here
import ProtectedRoute from '@/components/ProtectedRoute';
import Layout from '@/components/Layout';
import Login from '@/pages/Login';
import Register from '@/pages/Register';
import ForgotPassword from '@/pages/ForgotPassword';
import ResetPassword from '@/pages/ResetPassword';
import Onboarding from './pages/Onboarding';
import Today from './pages/Today';
import Logs from './pages/Logs';
import Trip from './pages/Trip';
import Inspection from './pages/Inspection';
import More from './pages/More';
import Compliance from './pages/Compliance';
import Documents from './pages/Documents';
import EngineTests from './pages/EngineTests';
import VehicleInspection from './pages/VehicleInspection';
import LogAssistant from '@/pages/LogAssistant';
import Ifta from '@/pages/Ifta';
import AgriculturalClaims from '@/pages/AgriculturalClaims';

const AuthenticatedApp = () => {
  const { isLoadingAuth, isLoadingPublicSettings, authError, navigateToLogin } = useAuth();
  const location = useLocation();
  const isStandalone = ['/login', '/register', '/forgot-password', '/reset-password', '/onboarding'].includes(location.pathname);
  const sectionKey = isStandalone ? location.pathname : '__app_shell__';

  // Show loading spinner while checking app public settings or auth
  if (isLoadingPublicSettings || isLoadingAuth) {
    return (
      <div className="fixed inset-0 flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-slate-200 border-t-slate-800 rounded-full animate-spin"></div>
      </div>
    );
  }

  // Handle authentication errors
  if (authError) {
    if (authError.type === 'user_not_registered') {
      return <UserNotRegisteredError />;
    } else if (authError.type === 'auth_required') {
      // Redirect to login automatically
      navigateToLogin();
      return null;
    }
  }

  // Render the main app
  return (
    <AnimatePresence mode="wait">
      <motion.div
        key={sectionKey}
        initial={{ x: 24, opacity: 0 }}
        animate={{ x: 0, opacity: 1 }}
        exit={{ x: -24, opacity: 0 }}
        transition={{ duration: 0.2, ease: 'easeInOut' }}
      >
      <Routes location={location}>
      <Route path="/login" element={<Login />} />
      <Route path="/register" element={<Register />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route element={<ProtectedRoute unauthenticatedElement={<Navigate to="/login" replace />} />}>
        <Route path="/onboarding" element={<Onboarding />} />
        <Route element={<Layout />}>
          <Route path="/" element={<Today />} />
          <Route path="/logs" element={<Logs key="canonical-timeline-v3" />} />
          <Route path="/trip" element={<Trip />} />
          <Route path="/inspection" element={<Inspection />} />
          <Route path="/more" element={<More />} />
          <Route path="/compliance" element={<Compliance />} />
          <Route path="/documents" element={<Documents />} />
          <Route path="/engine-tests" element={<EngineTests />} />
          <Route path="/vehicle-inspection" element={<VehicleInspection />} />
          <Route path="/log-assistant" element={<LogAssistant key="current-log-assistant-v2" />} />
          <Route path="/ifta" element={<Ifta />} />
          <Route path="/agricultural" element={<AgriculturalClaims />} />
        </Route>
      </Route>
      <Route path="*" element={<PageNotFound />} />
      </Routes>
      </motion.div>
    </AnimatePresence>
  );
};


function App() {
  return (
    <AuthProvider>
      <ThemeProvider>
      <QueryClientProvider client={queryClientInstance}>
        <Router>
          <ScrollToTop />
          <TabStackProvider>
            <AuthenticatedApp />
          </TabStackProvider>
        </Router>
        <Toaster />
      </QueryClientProvider>
      </ThemeProvider>
    </AuthProvider>
  )
}

export default App