import React, { useState } from 'react';
import { Bell, CheckCircle2, ExternalLink, Info, ShoppingBag, X, AlertCircle } from 'lucide-react';
import { AuthModal } from './components/AuthModal.tsx';
import { CustomerPortal } from './components/CustomerPortal.tsx';
import { AppProvider, useApp } from './context/AppContext.tsx';
import { DRIVER_PORTAL_URL, OWNER_PORTAL_URL } from './lib/api.ts';

function PlatformShell() {
  const {
    user,
    setAuthModalOpen,
    notifications,
    unreadCount,
    markAllNotificationsRead,
    toasts,
    dismissToast,
  } = useApp();

  const [notifOpen, setNotifOpen] = useState(false);

  return (
    <div className="min-h-screen bg-[#FAFAFD] text-zinc-900">
      {/* Customer Top Bar */}
      <div className="bg-violet-950 text-violet-100 text-xs border-b border-violet-900">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-2 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="px-3 py-1.5 rounded-lg font-semibold inline-flex items-center gap-1.5 bg-white text-violet-950 whitespace-nowrap">
              <img src="/cafe247-icon.png" alt="Cafe 24/7" className="w-4 h-4 rounded-sm object-cover" />
              <span>Cafe 24/7</span>
            </span>
            <span className="hidden sm:inline text-violet-200/90">
              Hyperlocal delivery from neighbourhood stores in minutes
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <a
              href={OWNER_PORTAL_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden md:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-violet-200 hover:bg-violet-900 hover:text-white transition-colors whitespace-nowrap"
            >
              <span>Owner Portal</span>
              <ExternalLink className="w-3 h-3" />
            </a>
            <a
              href={DRIVER_PORTAL_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden md:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-violet-200 hover:bg-violet-900 hover:text-white transition-colors whitespace-nowrap"
            >
              <span>Driver Portal</span>
              <ExternalLink className="w-3 h-3" />
            </a>

            {/* Real-Time Notifications */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setNotifOpen(!notifOpen);
                  if (!notifOpen && unreadCount > 0) markAllNotificationsRead();
                }}
                className="relative px-2.5 py-1.5 rounded-lg hover:bg-violet-900 inline-flex items-center gap-1.5 text-violet-100"
                aria-label="Real-time notifications"
              >
                <Bell className="w-3.5 h-3.5" />
                <span className="font-mono tabular-nums">{unreadCount > 0 ? unreadCount : notifications.length}</span>
              </button>

              {notifOpen && (
                <div className="absolute right-0 mt-2 w-80 bg-white text-zinc-900 rounded-2xl border border-violet-200 shadow-2xl z-50 overflow-hidden">
                  <div className="px-4 py-3 bg-[#F4F2F9] border-b border-violet-200 flex items-center justify-between">
                    <span className="text-xs font-bold text-violet-950">Live Notifications</span>
                    <button
                      type="button"
                      onClick={() => setNotifOpen(false)}
                      className="text-zinc-500 hover:text-zinc-900"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <div className="max-h-80 overflow-y-auto divide-y divide-zinc-100">
                    {notifications.length === 0 ? (
                      <div className="p-6 text-center text-xs text-zinc-500">No notifications yet.</div>
                    ) : (
                      notifications.map((n) => (
                        <div key={n.id} className="p-3.5 text-xs">
                          <div className="font-bold text-zinc-900">{n.title}</div>
                          <div className="text-zinc-600 mt-0.5">{n.message}</div>
                          <div className="text-[10px] font-mono text-zinc-400 mt-1">
                            {new Date(n.created_at).toLocaleTimeString()}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => setAuthModalOpen(true)}
              className="px-3 py-1.5 rounded-lg bg-violet-800 hover:bg-violet-700 text-white font-semibold whitespace-nowrap"
            >
              {user ? `${user.name} · Account` : 'Sign In'}
            </button>
          </div>
        </div>
      </div>

      {/* Customer Storefront */}
      <CustomerPortal onOpenPortalModal={() => setAuthModalOpen(true)} />

      <AuthModal />

      {/* Toast Stack */}
      <div className="fixed bottom-20 md:bottom-5 right-4 z-50 flex flex-col gap-2 max-w-sm w-[calc(100%-2rem)] sm:w-auto pointer-events-none">
        {toasts.map((t) => (
          <div
            key={t.id}
            className="pointer-events-auto bg-white border border-violet-200 rounded-2xl shadow-xl px-4 py-3 flex items-start gap-3"
          >
            {t.tone === 'success' && <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />}
            {t.tone === 'error' && <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />}
            {t.tone === 'info' && <Info className="w-4 h-4 text-violet-700 shrink-0 mt-0.5" />}
            <div className="flex-1 min-w-0">
              <div className="text-xs font-bold text-zinc-950">{t.title}</div>
              {t.message && <div className="text-xs text-zinc-600 mt-0.5">{t.message}</div>}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(t.id)}
              className="text-zinc-400 hover:text-zinc-700 shrink-0"
              aria-label="Dismiss notification"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function App() {
  return (
    <AppProvider>
      <PlatformShell />
    </AppProvider>
  );
}
