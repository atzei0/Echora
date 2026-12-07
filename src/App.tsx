import React, { useState, useEffect, Suspense, useTransition } from 'react';
import { NoteNotation, PracticeSession, SavedRecording, VocalRangeProfile } from './types';
import { Navbar } from './components/Navbar';
import { StartHereView } from './components/StartHereView';
import echoraLogo from './assets/images/echora_logo_nav.webp';
import { LanguageProvider, useLanguage } from './context/LanguageContext';
import { AuthProvider, useAuth } from './context/AuthContext';
import { RoutineQueueProvider } from './context/RoutineQueueContext';
import {
  LazyVocalExercisePlayer,
  LazyVocalWorkoutView,
  LazyVocalCooldownView,
  LazyPitchDetectorView,
  LazyVocalRangeTester,
  LazyToolsView,
  LazyPracticeHistory,
  LazyAboutView,
  LazySubscriptionsView,
  LazyUserProfileView,
  LazyAuthModal,
  LazySubscriptionModal,
  prefetchTab,
  prefetchAuthModal,
  prefetchSubscriptionModal,
} from './utils/lazyRoutes';

interface HistoryEntry {
  tab: string;
  subTool?: 'range' | 'tuner' | 'breathing' | 'routine' | 'tempo';
  fromLabel?: string;
}

export interface CheckoutReturnInfo {
  status: 'success' | 'cancelled';
  sessionId: string | null;
  plan?: string | null;
}

function parseStripeReturnFromLocation(): CheckoutReturnInfo | null {
  try {
    const hash = window.location.hash || '';
    const search = window.location.search || '';
    const searchParams = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
    const hashQueryIdx = hash.indexOf('?');
    const hashParams = new URLSearchParams(hashQueryIdx >= 0 ? hash.slice(hashQueryIdx + 1) : '');

    const sessionId = hashParams.get('session_id') || searchParams.get('session_id');
    const plan = hashParams.get('plan') || searchParams.get('plan');

    if (hash.includes('payment-success') || sessionId) {
      return { status: 'success', sessionId, plan };
    }
    if (hash.includes('payment-cancelled')) {
      return { status: 'cancelled', sessionId: null, plan: null };
    }
  } catch {
    // ignore URL parsing errors
  }
  return null;
}

function MainApp() {
  const { t, language } = useLanguage();
  const {
    user,
    isAuthReady,
    vocalProfile,
    sessions,
    recordings,
    preferredNotation: notation,
    setPreferredNotation: setNotation,
    saveVocalProfile: handleSaveProfile,
    recordExerciseCompletion: handleExerciseComplete,
    saveRecording: handleSaveRecording,
    deleteRecording: handleDeleteRecording,
    isAuthModalOpen,
    isSubscriptionModalOpen,
    closeSubscriptionModal,
    subscriptionModalMessage,
  } = useAuth();

  const [minLogoElapsed, setMinLogoElapsed] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const splashTimerId = window.setTimeout(() => {
      setMinLogoElapsed(true);
    }, 800);
    return () => {
      window.clearTimeout(splashTimerId);
    };
  }, []);

  useEffect(() => {
    if (!isAuthReady || typeof window === 'undefined') return;

    const tabsToPrefetch = ['exercises', 'workout', 'cooldown', 'tools', 'pricing', 'profile', 'about'];
    let cancelled = false;
    let timerId: number | undefined;
    let idleId: number | undefined;
    const childTimers: number[] = [];

    const schedulePrefetch = () => {
      if (cancelled) return;
      tabsToPrefetch.forEach((tab, index) => {
        childTimers.push(
          window.setTimeout(() => {
            if (!cancelled) prefetchTab(tab);
          }, index * 120)
        );
      });
      childTimers.push(
        window.setTimeout(() => {
          if (!cancelled) prefetchSubscriptionModal();
        }, tabsToPrefetch.length * 120)
      );
      if (!user) {
        childTimers.push(
          window.setTimeout(() => {
            if (!cancelled) prefetchAuthModal();
          }, (tabsToPrefetch.length + 1) * 120)
        );
      }
    };

    if (typeof (window as any).requestIdleCallback === 'function') {
      idleId = (window as any).requestIdleCallback(schedulePrefetch, { timeout: 1500 });
    } else {
      timerId = window.setTimeout(schedulePrefetch, 800);
    }

    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
      childTimers.forEach((id) => window.clearTimeout(id));
      if (idleId !== undefined && typeof (window as any).cancelIdleCallback === 'function') {
        (window as any).cancelIdleCallback(idleId);
      }
    };
  }, [isAuthReady, user]);
  const [, startTransition] = useTransition();
  const [checkoutReturnInfo, setCheckoutReturnInfo] = useState<CheckoutReturnInfo | null>(() =>
    parseStripeReturnFromLocation()
  );
  const [activeTab, setActiveTab] = useState<string>(() => {
    const parsed = parseStripeReturnFromLocation();
    if (parsed) return 'pricing';
    if (typeof window !== 'undefined' && window.location.hash === '#profile') return 'profile';
    return 'start';
  });
  const [startSubTool, setStartSubTool] = useState<'range' | 'tuner' | 'breathing' | 'routine' | 'tempo'>('range');
  const [navHistory, setNavHistory] = useState<HistoryEntry[]>(() => {
    const parsed = parseStripeReturnFromLocation();
    if (parsed) return [{ tab: 'pricing' }];
    return [{ tab: 'start', subTool: 'range' }];
  });

  const handleNavigate = (
    targetTab: string,
    subTool?: 'range' | 'tuner' | 'breathing' | 'routine' | 'tempo',
    fromLabel?: string
  ) => {
    if (targetTab === activeTab && (!subTool || subTool === startSubTool)) return;

    const currentEntry: HistoryEntry = {
      tab: activeTab,
      subTool: activeTab === 'start' ? startSubTool : undefined,
      fromLabel:
        fromLabel ||
        (activeTab === 'start' && startSubTool === 'range'
          ? (language === 'en' ? 'Vocal Range' : 'Estensione Vocale')
          : undefined),
    };

    prefetchTab(targetTab);

    startTransition(() => {
      setNavHistory((prev) => [...prev, currentEntry]);
      if (subTool) {
        setStartSubTool(subTool);
      } else if (targetTab === 'tools') {
        setStartSubTool('range');
      }
      setActiveTab(targetTab);
    });

    try {
      window.history.pushState({ tab: targetTab, subTool }, '', window.location.pathname);
    } catch {
      // ignore
    }
  };

  const handleGoBack = () => {
    if (navHistory.length > 1) {
      const updated = [...navHistory];
      const previous = updated.pop()!;
      prefetchTab(previous.tab);
      startTransition(() => {
        setNavHistory(updated);
        if (previous.subTool) {
          setStartSubTool(previous.subTool);
        }
        setActiveTab(previous.tab);
      });
    } else {
      startTransition(() => {
        setActiveTab('start');
        setStartSubTool('range');
      });
    }
  };

  // Scroll to top on active tab change
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
  }, [activeTab]);

  useEffect(() => {
    const initialReturn = parseStripeReturnFromLocation();
    if (initialReturn) {
      setCheckoutReturnInfo(initialReturn);
      setActiveTab('pricing');
    }

    try {
      window.history.replaceState(
        initialReturn ? { tab: 'pricing' } : { tab: activeTab, subTool: startSubTool },
        '',
        window.location.pathname
      );
    } catch {
      // ignore
    }

    const handleHashChange = () => {
      const nextReturn = parseStripeReturnFromLocation();
      if (nextReturn) {
        prefetchTab('pricing');
        startTransition(() => {
          setCheckoutReturnInfo(nextReturn);
          setActiveTab('pricing');
        });
        try {
          window.history.replaceState({ tab: 'pricing' }, '', window.location.pathname);
        } catch {}
      }
    };

    const handlePopState = (e: PopStateEvent) => {
      if (e.state && e.state.tab) {
        prefetchTab(e.state.tab);
        startTransition(() => {
          setActiveTab(e.state.tab);
          if (e.state.subTool) {
            setStartSubTool(e.state.subTool);
          }
        });
      } else {
        handleGoBack();
      }
    };

    window.addEventListener('hashchange', handleHashChange);
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('hashchange', handleHashChange);
      window.removeEventListener('popstate', handlePopState);
    };
  }, [navHistory]);

  const lastEntry = navHistory[navHistory.length - 1];
  let backButtonLabel: string | undefined;
  if (lastEntry) {
    if (lastEntry.fromLabel) {
      backButtonLabel = `← ${lastEntry.fromLabel}`;
    } else if (lastEntry.tab === 'start') {
      backButtonLabel =
        lastEntry.subTool === 'routine'
          ? (language === 'en' ? '← Routine Generator' : '← Generatore di Routine')
          : (language === 'en' ? '← Start Here' : '← Inizia qui');
    } else if (lastEntry.tab === 'workout') {
      backButtonLabel = language === 'en' ? '← Workout' : '← Allenamento';
    } else if (lastEntry.tab === 'exercises') {
      backButtonLabel = language === 'en' ? '← Warm-up' : '← Riscaldamento';
    } else if (lastEntry.tab === 'cooldown') {
      backButtonLabel = language === 'en' ? '← Cool-down' : '← Defaticamento';
    } else if (lastEntry.tab === 'tools') {
      backButtonLabel = language === 'en' ? '← Other Tools' : '← Altri Strumenti';
    } else if (lastEntry.tab === 'profile') {
      backButtonLabel = language === 'en' ? '← Profile' : '← Profilo';
    }
  }

  // Derived Stats
  const totalMinutes = Math.round(
    sessions.reduce((acc, curr) => acc + curr.durationMinutes, 0)
  );
  const streak = sessions.length > 0 ? Math.min(30, Math.max(1, sessions.length)) : 1;

  if (!isAuthReady || !minLogoElapsed) {
    return (
      <div
        className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center justify-center p-6 select-none"
        role="status"
        aria-live="polite"
        aria-busy="true"
        aria-label="Echora"
        data-testid="auth-loading-gate"
      >
        <div className="flex flex-col items-center gap-3">
          <div className="w-16 h-16 rounded-full overflow-hidden shadow-lg shadow-sky-500/20 border-2 border-sky-400/60 bg-slate-950 flex items-center justify-center">
            <img
              src={echoraLogo}
              alt="Echora"
              width={64}
              height={64}
              decoding="async"
              className="w-full h-full object-cover scale-110"
            />
          </div>
          <span
            className="tracking-wide leading-none"
            style={{
              fontFamily: "'Amita', cursive, serif",
              fontWeight: 'bold',
              fontSize: '30px',
              color: '#5cfeec',
            }}
          >
            Echora
          </span>
          <div
            className="mt-2 w-5 h-5 rounded-full border-2 border-slate-800 border-t-sky-400 animate-spin"
            aria-hidden="true"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-indigo-500 selection:text-white">
      {/* Top Navbar */}
      <Navbar
        activeTab={activeTab}
        setActiveTab={(tab) => handleNavigate(tab)}
        notation={notation}
        setNotation={setNotation}
        vocalProfile={vocalProfile}
        practiceStreak={streak}
        totalMinutes={totalMinutes}
      />

      {/* Main Tab Views */}
      <main className="flex-1">
        <Suspense
          fallback={
            <div
              className="min-h-[60vh] bg-slate-950"
              aria-busy="true"
              aria-label="Echora"
            />
          }
        >
          {activeTab === 'start' && (
            <StartHereView
              notation={notation}
              vocalProfile={vocalProfile}
              onSaveProfile={handleSaveProfile}
              onNavigate={handleNavigate}
              activeSubTool={startSubTool}
              onSubToolChange={(st) => setStartSubTool(st)}
            />
          )}

          {activeTab === 'exercises' && (
            <LazyVocalExercisePlayer
              notation={notation}
              vocalProfile={vocalProfile}
              onExerciseComplete={handleExerciseComplete}
              allowedCategories={['SOVT', 'Vocalizzi']}
              title="Riscaldamento Vocale"
              sectionBadge="Sezione Riscaldamento"
              onNavigate={handleNavigate}
              onGoBack={handleGoBack}
              canGoBack={true}
              backButtonLabel={backButtonLabel}
            />
          )}

          {activeTab === 'workout' && (
            <LazyVocalWorkoutView
              notation={notation}
              vocalProfile={vocalProfile}
              onExerciseComplete={handleExerciseComplete}
              onNavigate={handleNavigate}
              onGoBack={handleGoBack}
              canGoBack={true}
              backButtonLabel={backButtonLabel}
            />
          )}

          {activeTab === 'cooldown' && (
            <LazyVocalCooldownView
              notation={notation}
              vocalProfile={vocalProfile}
              onExerciseComplete={handleExerciseComplete}
              onNavigate={handleNavigate}
              onGoBack={handleGoBack}
              canGoBack={true}
              backButtonLabel={backButtonLabel}
            />
          )}

          {activeTab === 'tools' && (
            <LazyToolsView
              notation={notation}
              vocalProfile={vocalProfile}
              onSaveProfile={handleSaveProfile}
              onNavigate={handleNavigate}
              initialSubTool={startSubTool}
            />
          )}

          {activeTab === 'about' && (
            <LazyAboutView onNavigate={(tab) => handleNavigate(tab)} />
          )}

          {activeTab === 'pricing' && (
            <LazySubscriptionsView
              onNavigate={(tab) => handleNavigate(tab)}
              checkoutReturnInfo={checkoutReturnInfo}
              onClearCheckoutReturn={() => setCheckoutReturnInfo(null)}
            />
          )}

          {activeTab === 'profile' && (
            <LazyUserProfileView
              vocalProfile={vocalProfile}
              sessions={sessions}
              recordings={recordings}
              onNavigate={(tab, subTool, fromLabel) => handleNavigate(tab, subTool, fromLabel)}
            />
          )}

          {activeTab === 'tuner' && <LazyPitchDetectorView notation={notation} />}

          {activeTab === 'range_test' && (
            <LazyVocalRangeTester
              notation={notation}
              vocalProfile={vocalProfile}
              onSaveProfile={handleSaveProfile}
            />
          )}

          {activeTab === 'journal' && (
            <LazyPracticeHistory
              sessions={sessions}
              recordings={recordings}
              onSaveRecording={handleSaveRecording}
              onDeleteRecording={handleDeleteRecording}
              streak={streak}
              totalMinutes={totalMinutes}
            />
          )}
        </Suspense>
      </main>

      {/* Footer Banner */}
      <footer className="bg-slate-900 border-t border-slate-800 py-4 px-4 text-center text-xs text-slate-400">
        <div className="max-w-7xl mx-auto flex items-center justify-center">
          <span className="text-slate-400 text-xs">
            <strong className="font-brand font-bold text-slate-200 tracking-wider">Echora</strong> © 2026 — {t('subTitle')}
          </span>
        </div>
      </footer>

      {isAuthModalOpen && (
        <Suspense fallback={null}>
          <LazyAuthModal
            onNavigateToProfile={() => {
              prefetchTab('profile');
              startTransition(() => setActiveTab('profile'));
            }}
          />
        </Suspense>
      )}

      {isSubscriptionModalOpen && (
        <Suspense fallback={null}>
          <LazySubscriptionModal
            isOpen={isSubscriptionModalOpen}
            onClose={closeSubscriptionModal}
            message={subscriptionModalMessage}
            onNavigateToPricing={() => {
              closeSubscriptionModal();
              handleNavigate('pricing');
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

export default function App() {
  return (
    <LanguageProvider>
      <AuthProvider>
        <RoutineQueueProvider>
          <MainApp />
        </RoutineQueueProvider>
      </AuthProvider>
    </LanguageProvider>
  );
}

