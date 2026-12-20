import React, { useState, useEffect, useRef } from 'react';
import { 
  User, Mail, Flame, Trophy, Award, CheckCircle2, ShieldCheck, 
  Sparkles, Calendar, Edit2, Save, X, ArrowRight, Zap, Music, 
  Clock, Mic, RefreshCw, Send, Check, LogOut, Inbox, Camera, Upload,
  Play, Sliders, Plus, FolderOpen, AlertCircle, XCircle, Tag
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { auth } from '../lib/firebase';
import { VocalRangeProfile, PracticeSession, SavedRecording } from '../types';
import { useLanguage } from '../context/LanguageContext';
import { useRoutineQueue, RoutineQueueItem } from '../context/RoutineQueueContext';
import { SimulatedInboxModal } from './SimulatedInboxModal';
import {
  INPUT_LIMITS,
  ALLOWED_AVATAR_MIME_TYPES,
  validatePersonName,
  isTrustedStripeRedirectUrl,
} from '../utils/validation';
import {
  PlanSwitchConfirmModal,
  formatSubscriptionPlanName,
  formatPlanPriceLabel,
  formatEuroCents,
  formatDateIt,
  formatDateShortIt,
  formatShortPlanLabel,
  formatCompactEuroCents,
} from './SubscriptionModals';

interface SavedCustomRoutine {
  id: string;
  name: string;
  description?: string;
  createdAt: number;
  updatedAt: number;
  steps: any[];
}

interface UserProfileViewProps {
  vocalProfile: VocalRangeProfile | null;
  sessions: PracticeSession[];
  recordings: SavedRecording[];
  onNavigate: (tab: string, subTool?: 'range' | 'tuner' | 'breathing' | 'routine', fromLabel?: string) => void;
  portalReturnPending?: boolean;
  onClearPortalReturn?: () => void;
}

const PORTAL_CANCEL_SNAPSHOT_PREFIX = 'echora_portal_cancel_snapshot_';

interface PortalCancelSnapshot {
  uid: string;
  prevCancelAtPeriodEnd: boolean;
  prevStatus: string | null;
  prevNextChargeAmount: number | null;
  createdAt: number;
}

export const UserProfileView: React.FC<UserProfileViewProps> = ({
  vocalProfile,
  sessions,
  recordings,
  onNavigate,
  portalReturnPending = false,
  onClearPortalReturn,
}) => {
  const { 
    user, 
    isAuthReady,
    customRoutines: allCustomRoutines,
    setActiveCustomRoutineId,
    updateUser, 
    sendConfirmationEmail, 
    verifyEmail,
    refreshSubscriptionStatus,
    lastRegistrationNotification,
    clearRegistrationNotification,
    logout,
  } = useAuth();
  
  const { language, t } = useLanguage();
  const isEn = language === 'en';
  const { startRoutineQueue } = useRoutineQueue();

  // Synchronized custom routines (strictly user-created routines with at least 1 exercise)
  const customRoutines = (allCustomRoutines || []).filter(
    (r) => r && r.steps && r.steps.length > 0 && !r.id.startsWith('preset_') && !r.id.includes('preset')
  );

  const handleLaunchCustomRoutine = (routine: SavedCustomRoutine) => {
    if (!routine.steps || routine.steps.length === 0) {
      onNavigate('start', 'routine', isEn ? 'User Profile' : 'Profilo Utente');
      return;
    }

    const queueSteps: RoutineQueueItem[] = routine.steps.map((s) => ({
      id: s.id,
      title: s.title,
      duration: '',
      vowel: s.vowel || 'A',
      focus: s.category || 'Allenamento',
      category: s.category || 'Allenamento',
      scalePattern: s.scalePattern || 'five_notes',
      exerciseId: s.exerciseId,
      targetTab: s.targetTab || 'workout',
      bpm: s.bpm || 120,
      items: [`Suono: ${s.vowel}`, `Tempo: ${s.bpm} BPM`, `Categoria: ${s.category}`],
    }));

    startRoutineQueue(routine.name, isEn ? 'Custom' : 'Personalizzata', queueSteps, 0);
    const targetTab = queueSteps[0]?.targetTab || 'exercises';
    onNavigate(targetTab, 'routine', isEn ? 'User Profile' : 'Profilo Utente');
  };

  // Modal and edit form state
  const [isInboxModalOpen, setIsInboxModalOpen] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editFirstName, setEditFirstName] = useState(user?.firstName || '');
  const [editLastName, setEditLastName] = useState(user?.lastName || '');
  const [saveSuccessMsg, setSaveSuccessMsg] = useState('');
  const [profileErrorMsg, setProfileErrorMsg] = useState('');
  
  const [confirmSwitchTarget, setConfirmSwitchTarget] = useState<'monthly' | 'annual' | null>(null);
  const [switchingPlan, setSwitchingPlan] = useState(false);
  const [cancelingRenewal, setCancelingRenewal] = useState(false);
  const [verifyingPortalReturn, setVerifyingPortalReturn] = useState(false);
  const [cancelingPending, setCancelingPending] = useState(false);
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null);
  const [subscriptionNotice, setSubscriptionNotice] = useState<string | null>(null);
  const [promoCodeInput, setPromoCodeInput] = useState('');
  const [applyingPromo, setApplyingPromo] = useState(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [promoSuccess, setPromoSuccess] = useState<string | null>(null);
  const [checkingVerification, setCheckingVerification] = useState(false);

  const awaitingIframePortalReturnRef = useRef(false);
  const verifyingPortalReturnRef = useRef(false);

  useEffect(() => {
    setIsInboxModalOpen(false);
    setIsEditing(false);
    setEditFirstName(user?.firstName || '');
    setEditLastName(user?.lastName || '');
    setSaveSuccessMsg('');
    setProfileErrorMsg('');
    setConfirmSwitchTarget(null);
    setSwitchingPlan(false);
    setCancelingRenewal(false);
    setVerifyingPortalReturn(false);
    setCancelingPending(false);
    setSubscriptionError(null);
    setSubscriptionNotice(null);
    setPromoCodeInput('');
    setApplyingPromo(false);
    setPromoError(null);
    setPromoSuccess(null);
    setCheckingVerification(false);
    awaitingIframePortalReturnRef.current = false;
    verifyingPortalReturnRef.current = false;
  }, [user?.id]);

  useEffect(() => {
    if (isEditing && user) {
      setEditFirstName(user.firstName || '');
      setEditLastName(user.lastName || '');
      setProfileErrorMsg('');
    }
  }, [isEditing, user?.firstName, user?.lastName]);

  const handleConfirmPlanSwitch = async () => {
    if (!user?.id || !confirmSwitchTarget) return;
    setSwitchingPlan(true);
    setSubscriptionError(null);
    setSubscriptionNotice(null);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        throw new Error('Sessione di autenticazione scaduta o non valida. Effettua nuovamente il login.');
      }

      const res = await fetch('/api/schedule-plan-change', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ plan: confirmSwitchTarget }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Impossibile programmare il cambio piano.');
      }

      await refreshSubscriptionStatus(true);
      setConfirmSwitchTarget(null);
      const pendingDateShort = formatDateShortIt(data.pendingPlanStartsAt || user.subscriptionPeriodEnd);
      const currentShort = formatShortPlanLabel(data.currentPlan || user.subscriptionPlan);
      const nextShort = formatShortPlanLabel(data.pendingPlan || confirmSwitchTarget);
      const amountSuffix =
        typeof data.pendingPlanAmount === 'number'
          ? `, con addebito di ${formatCompactEuroCents(data.pendingPlanAmount)}`
          : '';
      setSubscriptionNotice(
        data.message ||
          `Cambio piano effettuato con successo! Alla scadenza del ${currentShort} (il ${pendingDateShort}) si attiverà il ${nextShort}${amountSuffix}.`
      );
    } catch (err: any) {
      console.error('Errore cambio piano da Profilo:', err);
      setSubscriptionError(err.message || 'Errore durante la programmazione del cambio piano.');
      setConfirmSwitchTarget(null);
    } finally {
      setSwitchingPlan(false);
    }
  };

  const verifyPortalReturnStatus = async () => {
    if (!user?.id || !auth.currentUser || verifyingPortalReturnRef.current) return;
    verifyingPortalReturnRef.current = true;
    setVerifyingPortalReturn(true);
    setSubscriptionError(null);

    const snapshotKey = `${PORTAL_CANCEL_SNAPSHOT_PREFIX}${user.id}`;
    let snapshot: PortalCancelSnapshot | null = null;
    try {
      const rawSnapshot = sessionStorage.getItem(snapshotKey);
      if (rawSnapshot) {
        const parsed = JSON.parse(rawSnapshot) as PortalCancelSnapshot;
        if (parsed && parsed.uid === user.id && Date.now() - parsed.createdAt < 30 * 60 * 1000) {
          snapshot = parsed;
        }
      }
      sessionStorage.removeItem(snapshotKey);
    } catch {}

    try {
      const token = await auth.currentUser.getIdToken(true);
      if (!token) {
        throw new Error('Sessione di autenticazione scaduta o non valida. Effettua nuovamente il login.');
      }

      const statusRes = await fetch('/api/subscription-status', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const statusData = await statusRes.json().catch(() => ({}));
      await refreshSubscriptionStatus(true);

      if (!statusRes.ok) {
        throw new Error(
          statusData?.error || 'Impossibile verificare lo stato aggiornato dell\'abbonamento su Stripe.'
        );
      }

      if (
        statusData?.subscriptionStatus === 'canceled' ||
        statusData?.subscriptionStatus === 'inactive' ||
        statusData?.isPremium === false
      ) {
        setSubscriptionNotice('Abbonamento annullato secondo la verifica su Stripe.');
      } else if (statusData?.cancelAtPeriodEnd === true) {
        setSubscriptionNotice(
          statusData?.subscriptionPeriodEnd
            ? `Rinnovo automatico annullato. Il tuo abbonamento resta attivo fino al ${formatDateIt(statusData.subscriptionPeriodEnd)} senza ulteriori addebiti.`
            : 'Rinnovo automatico annullato. Nessun altro addebito verrà effettuato.'
        );
      } else if (
        statusData?.isPremium &&
        !statusData?.cancelAtPeriodEnd &&
        statusData?.stripeVerified !== false &&
        (statusData?.hasActiveDiscount === true ||
          (typeof statusData?.nextChargeAmount === 'number' &&
            snapshot?.prevNextChargeAmount !== null &&
            snapshot?.prevNextChargeAmount !== undefined &&
            statusData.nextChargeAmount < snapshot.prevNextChargeAmount))
      ) {
        setSubscriptionNotice(
          typeof statusData?.nextChargeAmount === 'number'
            ? `Offerta applicata su Stripe: il tuo abbonamento rimane attivo con il prossimo rinnovo a ${formatEuroCents(statusData.nextChargeAmount)}.`
            : 'Offerta di fidelizzazione applicata su Stripe: il tuo abbonamento rimane attivo.'
        );
      } else if (snapshot) {
        setSubscriptionNotice(
          'Nessuna modifica applicata su Stripe: il tuo abbonamento resta regolarmente attivo.'
        );
      }
    } catch (err: any) {
      console.error('Errore verifica ritorno portale Stripe:', err);
      setSubscriptionError(
        err?.message || 'Impossibile verificare lo stato dell\'abbonamento al ritorno da Stripe.'
      );
    } finally {
      setVerifyingPortalReturn(false);
      verifyingPortalReturnRef.current = false;
      awaitingIframePortalReturnRef.current = false;
      onClearPortalReturn?.();
    }
  };

  useEffect(() => {
    if (!portalReturnPending || !isAuthReady || !user?.id) return;
    void verifyPortalReturnStatus();
  }, [portalReturnPending, isAuthReady, user?.id]);

  useEffect(() => {
    const handleTabReturn = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        awaitingIframePortalReturnRef.current
      ) {
        void verifyPortalReturnStatus();
      }
    };
    const handleFocusReturn = () => {
      if (awaitingIframePortalReturnRef.current) {
        void verifyPortalReturnStatus();
      }
    };
    window.addEventListener('focus', handleFocusReturn);
    document.addEventListener('visibilitychange', handleTabReturn);
    return () => {
      window.removeEventListener('focus', handleFocusReturn);
      document.removeEventListener('visibilitychange', handleTabReturn);
    };
  }, [user?.id]);

  const handleOpenCancelPortal = async () => {
    if (!user?.id) return;
    setCancelingRenewal(true);
    setSubscriptionError(null);
    setSubscriptionNotice(null);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        throw new Error('Sessione di autenticazione scaduta o non valida. Effettua nuovamente il login.');
      }

      const snapshot: PortalCancelSnapshot = {
        uid: user.id,
        prevCancelAtPeriodEnd: Boolean(user.cancelAtPeriodEnd),
        prevStatus: user.subscriptionStatus || null,
        prevNextChargeAmount: typeof user.nextChargeAmount === 'number' ? user.nextChargeAmount : null,
        createdAt: Date.now(),
      };
      try {
        sessionStorage.setItem(`${PORTAL_CANCEL_SNAPSHOT_PREFIX}${user.id}`, JSON.stringify(snapshot));
      } catch {}

      const res = await fetch('/api/create-portal-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ flow: 'subscription_cancel' }),
      });

      const data = await res.json();
      if (!res.ok) {
        try {
          sessionStorage.removeItem(`${PORTAL_CANCEL_SNAPSHOT_PREFIX}${user.id}`);
        } catch {}
        throw new Error(data.error || 'Impossibile aprire il percorso di annullamento su Stripe.');
      }

      if (!data.url || !isTrustedStripeRedirectUrl(data.url)) {
        try {
          sessionStorage.removeItem(`${PORTAL_CANCEL_SNAPSHOT_PREFIX}${user.id}`);
        } catch {}
        throw new Error('URL del portale Stripe non valido o non attendibile.');
      }

      const isIframe = window.self !== window.top;
      if (isIframe) {
        awaitingIframePortalReturnRef.current = true;
        window.open(data.url, '_blank', 'noopener,noreferrer');
      } else {
        window.location.href = data.url;
      }
    } catch (err: any) {
      console.error('Errore apertura Customer Portal Stripe:', err);
      setSubscriptionError(err.message || 'Errore durante l\'apertura del portale Stripe.');
    } finally {
      setCancelingRenewal(false);
    }
  };

  const handleCancelScheduledChange = async () => {
    if (!user?.id) return;
    setCancelingPending(true);
    setSubscriptionError(null);
    setSubscriptionNotice(null);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        throw new Error('Sessione di autenticazione scaduta o non valida. Effettua nuovamente il login.');
      }
      const res = await fetch('/api/cancel-scheduled-plan-change', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Impossibile annullare il cambio piano programmato.');
      }
      await refreshSubscriptionStatus(true);
      setSubscriptionNotice(
        data.message || 'Cambio piano programmato annullato. Il tuo abbonamento attuale rimane attivo.'
      );
    } catch (err: any) {
      console.error('Errore annullamento cambio programmato:', err);
      setSubscriptionError(err.message || 'Errore durante l\'annullamento del cambio programmato.');
    } finally {
      setCancelingPending(false);
    }
  };

  const handleApplyPromoCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user?.id) return;
    const code = promoCodeInput.trim();
    if (!code) {
      setPromoError('Inserisci un codice promozionale valido.');
      return;
    }
    setApplyingPromo(true);
    setPromoError(null);
    setPromoSuccess(null);
    setSubscriptionError(null);
    setSubscriptionNotice(null);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        throw new Error('Sessione di autenticazione scaduta o non valida. Effettua nuovamente il login.');
      }
      const res = await fetch('/api/apply-promo-code', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errorCode = typeof data?.errorCode === 'string' ? data.errorCode : '';
        if (errorCode === 'PROMO_ALREADY_REDEEMED') {
          throw new Error(
            data?.error || 'Codice promozionale già riscattato su questo account.'
          );
        }
        if (
          errorCode === 'PROMO_PLAN_NOT_ELIGIBLE' ||
          errorCode === 'PROMO_COUPON_PRODUCT_MISMATCH' ||
          errorCode === 'PROMO_DISCOUNT_MISMATCH' ||
          errorCode === 'PROMO_INVALID_OR_INACTIVE' ||
          errorCode === 'INVALID_PROMO_CODE' ||
          errorCode === 'PROMO_CHECKOUT_IN_PROGRESS'
        ) {
          throw new Error(
            data?.error || 'Codice promozionale non valido o non idoneo per questo abbonamento.'
          );
        }
        if (
          errorCode === 'PROMO_DISCOUNT_NOT_APPLIED' ||
          errorCode === 'STRIPE_PROMO_REJECTED' ||
          errorCode === 'PROMO_SERVER_UNAVAILABLE' ||
          errorCode === 'SUBSCRIPTION_NOT_ACTIVE'
        ) {
          throw new Error(
            data?.error ||
              'Errore nell’applicazione dello sconto su Stripe. Nessun riscatto confermato.'
          );
        }
        throw new Error(data?.error || 'Impossibile applicare il codice promozionale.');
      }

      const normalizedUpper = code.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      const isVerifiedSingleUse =
        normalizedUpper !== 'LAPTGLUTENFREE' ||
        (typeof data?.discountAppliedAmount === 'number' &&
          data.discountAppliedAmount >= 500 &&
          data?.nextChargeAmount === 0 &&
          !data?.nextChargeAmountUncertain);

      if (data?.applied !== true || data?.discountVerified !== true || !isVerifiedSingleUse) {
        throw new Error(
          data?.error ||
            'Impossibile verificare l’effettiva applicazione dello sconto su Stripe. Nessun riscatto confermato.'
        );
      }

      await refreshSubscriptionStatus(true);
      setPromoCodeInput('');
      const verifiedDiscountText =
        typeof data.discountAppliedAmount === 'number'
          ? formatEuroCents(data.discountAppliedAmount)
          : null;
      const verifiedNextChargeText =
        typeof data.nextChargeAmount === 'number'
          ? formatEuroCents(data.nextChargeAmount)
          : null;
      const okMsg =
        typeof data.message === 'string' && data.message.trim().length > 0
          ? data.message
          : verifiedDiscountText && verifiedNextChargeText
            ? `Codice promozionale applicato e verificato su Stripe: sconto di ${verifiedDiscountText} confermato (prossimo addebito ${verifiedNextChargeText}).`
            : 'Codice promozionale applicato e verificato su Stripe.';
      setPromoSuccess(okMsg);
      setSubscriptionNotice(okMsg);
    } catch (err: any) {
      setPromoError(err?.message || 'Errore durante l\'applicazione del codice promozionale.');
    } finally {
      setApplyingPromo(false);
    }
  };

  const compressAvatarToDataUrl = (file: File): Promise<string> => {
    const TARGET_MAX_LENGTH = 480_000;

    const readAsDataUrl = (inputFile: File): Promise<string> =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          if (typeof reader.result === 'string') {
            resolve(reader.result);
          } else {
            reject(new Error('Lettura immagine non riuscita.'));
          }
        };
        reader.onerror = () => reject(new Error('Lettura immagine non riuscita.'));
        reader.readAsDataURL(inputFile);
      });

    const loadImage = (src: string): Promise<HTMLImageElement> =>
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Immagine non valida o danneggiata.'));
        img.src = src;
      });

    return readAsDataUrl(file).then(async (originalDataUrl) => {
      if (originalDataUrl.length <= TARGET_MAX_LENGTH) {
        return originalDataUrl;
      }

      const img = await loadImage(originalDataUrl);
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Impossibile elaborare l\'immagine nel browser.');
      }

      const maxDims = [512, 384, 256];
      const qualities = [0.85, 0.72, 0.58];
      const preferredFormats: Array<'image/webp' | 'image/jpeg'> =
        file.type === 'image/jpeg' ? ['image/jpeg', 'image/webp'] : ['image/webp', 'image/jpeg'];

      for (const maxDim of maxDims) {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        canvas.width = width;
        canvas.height = height;
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        for (const fmt of preferredFormats) {
          for (const q of qualities) {
            const candidate = canvas.toDataURL(fmt, q);
            if (
              candidate.startsWith(`data:${fmt};base64,`) &&
              candidate.length <= TARGET_MAX_LENGTH
            ) {
              return candidate;
            }
          }
        }
      }

      throw new Error('Immagine troppo complessa da ottimizzare per il salvataggio del profilo.');
    });
  };

  const handleAvatarFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setProfileErrorMsg('');

    if (!ALLOWED_AVATAR_MIME_TYPES.has(file.type)) {
      setProfileErrorMsg('Formato immagine non supportato. Usa JPG, PNG o WebP.');
      e.target.value = '';
      return;
    }

    if (file.size > INPUT_LIMITS.AVATAR_MAX_BYTES) {
      setProfileErrorMsg('Seleziona un\'immagine inferiore a 5 MB.');
      e.target.value = '';
      return;
    }

    try {
      const optimizedBase64 = await compressAvatarToDataUrl(file);
      updateUser({ avatarUrl: optimizedBase64 });
      setSaveSuccessMsg('Foto profilo aggiornata con successo!');
      setTimeout(() => setSaveSuccessMsg(''), 4000);
    } catch (err: any) {
      setProfileErrorMsg(err?.message || 'Errore durante il caricamento dell\'immagine.');
    } finally {
      e.target.value = '';
    }
  };

  if (!user) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-16 text-center space-y-6">
        <div className="w-20 h-20 mx-auto rounded-full bg-slate-900 border border-slate-800 flex items-center justify-center text-slate-500">
          <User className="w-10 h-10" />
        </div>
        <div className="space-y-2">
          <h2 className="text-2xl font-black text-white">Nessun Account Connesso</h2>
          <p className="text-sm text-slate-400 max-w-md mx-auto">
            Crea un account o accedi con Google per registrare i tuoi progressi, tracciare i giorni di seguito e sbloccare tutti gli achievement vocali.
          </p>
        </div>
      </div>
    );
  }

  const handleSaveProfile = (e: React.FormEvent) => {
    e.preventDefault();
    setProfileErrorMsg('');

    const firstRes = validatePersonName(editFirstName, 'Nome');
    if (!firstRes.valid) {
      setProfileErrorMsg(firstRes.error || 'Nome non valido.');
      return;
    }
    const lastRes = validatePersonName(editLastName, 'Cognome');
    if (!lastRes.valid) {
      setProfileErrorMsg(lastRes.error || 'Cognome non valido.');
      return;
    }

    updateUser({
      firstName: firstRes.cleaned,
      lastName: lastRes.cleaned,
    });
    setIsEditing(false);
    setSaveSuccessMsg('Profilo aggiornato con successo!');
    setTimeout(() => setSaveSuccessMsg(''), 4000);
  };

  // Calculate Gamification Stats
  const totalMinutes = Math.round(sessions.reduce((acc, s) => acc + s.durationMinutes, 0));
  const totalExercises = sessions.length;
  const totalRecordings = recordings.length;
  
  // Calculate XP & Level
  const calculatedXP = (user.xp || 150) + (totalMinutes * 10) + (totalExercises * 25) + (vocalProfile ? 100 : 0) + (totalRecordings * 20);
  const userLevel = Math.floor(calculatedXP / 250) + 1;
  const currentLevelXP = calculatedXP % 250;
  const nextLevelXP = 250;
  const progressPercent = Math.min(100, Math.round((currentLevelXP / nextLevelXP) * 100));

  // Days streak calculation
  const streakDays = Math.max(user.streakDays || 1, sessions.length > 0 ? Math.min(30, sessions.length) : 1);

  // Gamification Badges definition
  const badges = [
    {
      id: 'first_step',
      title: 'Primo Vocalizzo',
      titleEn: 'First Vocalise',
      description: 'Completa il tuo primo esercizio di riscaldamento.',
      descriptionEn: 'Complete your first warmup exercise.',
      icon: Music,
      color: 'from-sky-500 to-blue-600',
      unlocked: totalExercises >= 1,
      progress: Math.min(100, (totalExercises / 1) * 100),
    },
    {
      id: 'streak_3',
      title: 'Costanza d\'Acciaio',
      titleEn: 'Iron Consistency',
      description: 'Mantieni una serie di 3 giorni di seguito di allenamento.',
      descriptionEn: 'Maintain a 3-day workout streak.',
      icon: Flame,
      color: 'from-sky-400 to-cyan-500',
      unlocked: streakDays >= 3,
      progress: Math.min(100, (streakDays / 3) * 100),
    },
    {
      id: 'streak_7',
      title: 'Settimana di Fuoco',
      titleEn: 'Fire Week',
      description: 'Allenati per 7 giorni consecutivi senza interrompere la serie!',
      descriptionEn: 'Train for 7 consecutive days without breaking the streak!',
      icon: Zap,
      color: 'from-blue-500 to-indigo-600',
      unlocked: streakDays >= 7,
      progress: Math.min(100, (streakDays / 7) * 100),
    },
    {
      id: 'range_tester',
      title: 'Esploratore dell\'Estensione',
      titleEn: 'Range Explorer',
      description: 'Esegui il test completo dell\'estensione vocale.',
      descriptionEn: 'Complete the vocal range test.',
      icon: Mic,
      color: 'from-cyan-500 to-blue-500',
      unlocked: !!vocalProfile,
      progress: vocalProfile ? 100 : 0,
    },
    {
      id: 'high_pitch_gain',
      title: 'Ascesa agli Acuti',
      titleEn: 'High Note Rise',
      description: 'Raggiungi una nota acuta superiore a Sol4/G4.',
      descriptionEn: 'Reach a high note above G4.',
      icon: Trophy,
      color: 'from-sky-500 to-indigo-600',
      unlocked: vocalProfile ? vocalProfile.highestMidi >= 67 : false,
      progress: vocalProfile ? Math.min(100, ((vocalProfile.highestMidi - 55) / 12) * 100) : 0,
    },
    {
      id: 'voice_memos',
      title: 'Diario Vocale',
      titleEn: 'Voice Memo Journal',
      description: 'Registra e salva almeno 2 memo vocali.',
      descriptionEn: 'Record and save at least 2 voice memos.',
      icon: Award,
      color: 'from-blue-400 to-sky-600',
      unlocked: totalRecordings >= 2,
      progress: Math.min(100, (totalRecordings / 2) * 100),
    },
    {
      id: 'practice_30m',
      title: 'Cantante Seriale',
      titleEn: 'Serial Singer',
      description: 'Accumula almeno 30 minuti totali di riscaldamento.',
      descriptionEn: 'Accumulate at least 30 total minutes of warmup.',
      icon: Clock,
      color: 'from-cyan-400 to-teal-500',
      unlocked: totalMinutes >= 15,
      progress: Math.min(100, (totalMinutes / 15) * 100),
    },
  ];

  const unlockedCount = badges.filter(b => b.unlocked).length;

  return (
    <div className="max-w-6xl mx-auto px-4 py-8 sm:py-12 space-y-10">
      
      {/* Registration / Email Confirmation Notification Banner */}
      {lastRegistrationNotification && (
        <div className="p-4 rounded-2xl bg-gradient-to-r from-sky-950 via-slate-900 to-blue-950 border border-sky-500/50 text-sky-100 flex items-start sm:items-center justify-between gap-3 shadow-xl animate-fade-in">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-sky-500/20 text-sky-300 shrink-0">
              <Mail className="w-5 h-5" />
            </div>
            <p className="text-xs sm:text-sm font-medium leading-relaxed">
              {lastRegistrationNotification}
            </p>
          </div>
          <button
            onClick={clearRegistrationNotification}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Email Verification Reminder Banner for unverified Email/Password users */}
      {user.provider === 'email' && !user.emailVerified && (
        <div className="p-4 rounded-2xl bg-amber-950/50 border border-amber-500/40 text-amber-100 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-lg">
          <div className="space-y-0.5 text-xs">
            <p className="font-bold text-amber-300">Verifica il tuo indirizzo email</p>
            <p className="text-slate-300">
              Per completare la sicurezza dell&apos;account ({user.email}), conferma il link ricevuto via email.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => sendConfirmationEmail()}
              className="px-3 py-1.5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-xs font-bold cursor-pointer transition-colors"
            >
              Invia email verifica
            </button>
            <button
              type="button"
              disabled={checkingVerification}
              onClick={async () => {
                setCheckingVerification(true);
                await verifyEmail();
                setCheckingVerification(false);
              }}
              className="px-3 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black cursor-pointer transition-colors disabled:opacity-50"
            >
              {checkingVerification ? 'Controllo...' : 'Ho verificato'}
            </button>
          </div>
        </div>
      )}

      {saveSuccessMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-950/90 border border-emerald-500/50 text-emerald-200 text-xs text-center font-bold">
          {saveSuccessMsg}
        </div>
      )}

      {profileErrorMsg && (
        <div className="p-3.5 rounded-xl bg-red-950/90 border border-red-500/50 text-red-200 text-xs text-center font-bold">
          {profileErrorMsg}
        </div>
      )}

      {/* Unified Profile & Subscription Panel */}
      <div className="bg-slate-900 border border-slate-800 rounded-3xl p-5 sm:p-8 shadow-2xl relative overflow-hidden">
        {/* Glow backdrop */}
        <div className="absolute top-0 right-0 w-96 h-96 bg-sky-500/10 blur-3xl rounded-full pointer-events-none" />

        {/* Section 1: Informazioni personali */}
        <div className="relative z-10 space-y-5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-sky-400">
              <User className="w-3.5 h-3.5 shrink-0" />
              <span>Informazioni personali</span>
            </div>

            <button
              type="button"
              onClick={() => setIsEditing(!isEditing)}
              className="px-3.5 py-2 rounded-xl bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 whitespace-nowrap"
            >
              <Edit2 className="w-3.5 h-3.5 text-sky-400" />
              <span>{isEditing ? 'Annulla' : 'Modifica Profilo'}</span>
            </button>
          </div>

          <div className="flex flex-col sm:flex-row items-center gap-5 text-center sm:text-left">
            {/* User Avatar & Main Info */}
            <div className="relative group shrink-0">
              <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-full bg-gradient-to-tr from-sky-500 via-cyan-400 to-blue-600 p-1 shadow-xl shadow-sky-500/20 flex items-center justify-center shrink-0 overflow-hidden relative">
                {user.avatarUrl ? (
                  <img src={user.avatarUrl} alt={user.name} className="w-full h-full rounded-full object-cover" />
                ) : (
                  <span className="text-2xl sm:text-3xl font-black text-slate-950">
                    {user.firstName ? user.firstName.charAt(0).toUpperCase() : user.name.charAt(0).toUpperCase()}
                  </span>
                )}

                {/* Upload Overlay */}
                <label
                  htmlFor="avatar-file-input"
                  className="absolute inset-0 bg-slate-950/75 backdrop-blur-xs flex flex-col items-center justify-center text-white text-[11px] font-bold opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer rounded-full"
                  title="Clicca per caricare una foto dal tuo dispositivo"
                >
                  <Camera className="w-4 h-4 text-sky-400 mb-0.5" />
                  <span>Cambia Foto</span>
                </label>
              </div>

              <input
                id="avatar-file-input"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handleAvatarFileChange}
                className="hidden"
              />

              <div className="absolute -bottom-1 -right-1 p-1.5 rounded-full bg-slate-900 border border-slate-700 shadow-md text-sky-400" title={`Livello ${userLevel}`}>
                <Trophy className="w-3.5 h-3.5 fill-sky-400/20" />
              </div>
            </div>

            <div className="min-w-0 space-y-1">
              <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight break-words">
                {user.name}
              </h1>

              <p className="text-xs sm:text-sm text-slate-400 flex items-center justify-center sm:justify-start gap-1.5 min-w-0">
                <Mail className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                <span className="truncate">{user.email}</span>
              </p>
            </div>
          </div>

          {/* Inline Edit Form */}
          {isEditing && (
            <form onSubmit={handleSaveProfile} className="pt-5 border-t border-slate-800/90 space-y-5 bg-slate-950/60 p-5 sm:p-6 rounded-2xl border border-slate-800/80">
              <h3 className="text-sm font-black text-white flex items-center gap-2">
                <User className="w-4 h-4 text-sky-400" /> Modifica dati profilo e Foto
              </h3>

              {/* Avatar Selector in Edit Form */}
              <div className="space-y-2">
                <label className="block text-slate-400 font-bold text-xs">Foto Profilo (max 5 MB, JPG/PNG/WebP)</label>
                <div className="flex flex-wrap items-center gap-3">
                  <label
                    htmlFor="avatar-file-input-edit"
                    className="px-3.5 py-2 rounded-xl bg-sky-950/80 border border-sky-500/40 text-sky-200 hover:bg-sky-900 text-xs font-bold inline-flex items-center gap-2 cursor-pointer transition-colors"
                  >
                    <Upload className="w-4 h-4 text-sky-400" /> Carica Immagine
                  </label>
                  <input
                    id="avatar-file-input-edit"
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={handleAvatarFileChange}
                    className="hidden"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                <div>
                  <label className="block text-slate-400 font-bold mb-1.5">Nome</label>
                  <input
                    type="text"
                    required
                    maxLength={INPUT_LIMITS.NAME_MAX}
                    value={editFirstName}
                    onChange={(e) => setEditFirstName(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2.5 text-white outline-none focus:border-sky-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 font-bold mb-1.5">Cognome</label>
                  <input
                    type="text"
                    required
                    maxLength={INPUT_LIMITS.NAME_MAX}
                    value={editLastName}
                    onChange={(e) => setEditLastName(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2.5 text-white outline-none focus:border-sky-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 font-bold mb-1.5">Email (Account Verificato)</label>
                  <input
                    type="email"
                    disabled
                    readOnly
                    value={user.email}
                    className="w-full bg-slate-900/60 border border-slate-800 rounded-xl px-3.5 py-2.5 text-slate-400 outline-none cursor-not-allowed"
                  />
                </div>
              </div>

              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setIsEditing(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
                >
                  Annulla
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 shadow-md cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" /> Salva Modifiche
                </button>
              </div>
            </form>
          )}
        </div>

        {/* Section 2: Abbonamento */}
        <div className="mt-7 pt-7 border-t border-slate-800/90 space-y-5 relative z-10">

          {user.isCoach ? (
            <div className="flex items-start gap-3.5">
              <div className="p-3 rounded-2xl bg-purple-500/15 text-purple-300 border border-purple-500/30 shrink-0">
                <ShieldCheck className="w-6 h-6" />
              </div>
              <div className="space-y-1">
                <p className="text-xs font-bold text-purple-300">
                  Account Coach Autorizzato
                </p>
                <h3 className="text-lg sm:text-xl font-black text-white">
                  Accesso Completo Coach Illimitato
                </h3>
                <p className="text-xs sm:text-sm text-slate-300 leading-relaxed max-w-2xl">
                  Il tuo account ha accesso completo e illimitato a tutte le sezioni e funzionalità di Echora senza necessità di sottoscrivere alcun abbonamento.
                </p>
              </div>
            </div>
          ) : user.subscriptionStatus === 'active' || user.subscriptionStatus === 'trialing' ? (
            (() => {
              const currentPlan = user.subscriptionPlan;
              const targetSwitchPlan: 'monthly' | 'annual' | null =
                currentPlan === 'monthly'
                  ? 'annual'
                  : currentPlan === 'annual'
                    ? 'monthly'
                    : null;
              const isLegacyPlan = currentPlan !== 'monthly' && currentPlan !== 'annual';
              const endDateStr = formatDateIt(user.subscriptionPeriodEnd);
              const startDateStr = formatDateIt(user.subscriptionPeriodStart);
              const nextChargeDateStr = formatDateIt(
                user.nextChargeDate || user.pendingPlanStartsAt || user.subscriptionPeriodEnd
              );
              const nextChargeAmountStr = user.cancelAtPeriodEnd
                ? '0,00 €'
                : user.nextChargeAmountUncertain
                  ? 'Importo da verificare'
                  : typeof user.nextChargeAmount === 'number'
                    ? formatEuroCents(user.nextChargeAmount)
                    : 'Importo da verificare';

              const statusText =
                user.subscriptionStatus === 'trialing'
                  ? user.cancelAtPeriodEnd
                    ? 'In prova · Rinnovo annullato'
                    : 'Periodo di prova attivo'
                  : user.cancelAtPeriodEnd
                    ? 'Attivo · Rinnovo annullato'
                    : 'Abbonamento attivo';

              return (
                <>
                  <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4">
                    <div className="flex items-start gap-3.5 min-w-0">
                      <div
                        className={`p-3 rounded-2xl border shrink-0 ${
                          user.cancelAtPeriodEnd
                            ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                            : 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                        }`}
                      >
                        <ShieldCheck className="w-6 h-6" />
                      </div>
                      <div className="space-y-1 min-w-0">
                        <div
                          className={`inline-flex items-center gap-1.5 text-xs font-bold ${
                            user.cancelAtPeriodEnd ? 'text-amber-300' : 'text-emerald-400'
                          }`}
                        >
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>{statusText}</span>
                        </div>
                        <h3 className="text-lg sm:text-xl font-black text-white leading-snug">
                          {formatSubscriptionPlanName(currentPlan)}
                        </h3>
                        <p className="text-xs sm:text-sm text-sky-300 font-bold tabular-nums">
                          {formatPlanPriceLabel(currentPlan)}
                        </p>
                      </div>
                    </div>

                    {/* Pulsanti azione: Cambia piano & Annulla rinnovo (inclusi piani legacy quarterly/trial) */}
                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 w-full lg:w-auto shrink-0">
                      {targetSwitchPlan ? (
                        <button
                          type="button"
                          onClick={() => setConfirmSwitchTarget(targetSwitchPlan)}
                          disabled={
                            switchingPlan ||
                            Boolean(user.pendingPlan) ||
                            Boolean(user.cancelAtPeriodEnd)
                          }
                          className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-sky-500 to-cyan-500 hover:from-sky-400 hover:to-cyan-400 text-slate-950 font-black text-xs inline-flex items-center justify-center gap-1.5 shadow-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                        >
                          <Calendar className="w-4 h-4 shrink-0" />
                          <span>Cambia piano</span>
                        </button>
                      ) : isLegacyPlan ? (
                        <>
                          <button
                            type="button"
                            onClick={() => setConfirmSwitchTarget('monthly')}
                            disabled={
                              switchingPlan ||
                              Boolean(user.pendingPlan) ||
                              Boolean(user.cancelAtPeriodEnd)
                            }
                            className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white font-bold text-xs inline-flex items-center justify-center gap-1.5 shadow-md transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                          >
                            <Calendar className="w-4 h-4 text-sky-400 shrink-0" />
                            <span>Passa al mensile</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmSwitchTarget('annual')}
                            disabled={
                              switchingPlan ||
                              Boolean(user.pendingPlan) ||
                              Boolean(user.cancelAtPeriodEnd)
                            }
                            className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-sky-500 to-cyan-500 hover:from-sky-400 hover:to-cyan-400 text-slate-950 font-black text-xs inline-flex items-center justify-center gap-1.5 shadow-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                          >
                            <Calendar className="w-4 h-4 shrink-0" />
                            <span>Passa all&apos;annuale</span>
                          </button>
                        </>
                      ) : null}

                      {!user.cancelAtPeriodEnd && (
                        <button
                          type="button"
                          onClick={handleOpenCancelPortal}
                          disabled={cancelingRenewal || verifyingPortalReturn}
                          className="px-4 py-2.5 rounded-xl bg-slate-800/90 hover:bg-slate-800 border border-slate-700 text-amber-300 hover:text-amber-200 font-bold text-xs inline-flex items-center justify-center gap-1.5 transition-all disabled:opacity-50 cursor-pointer whitespace-nowrap"
                        >
                          {cancelingRenewal ? (
                            <RefreshCw className="w-4 h-4 shrink-0 animate-spin" />
                          ) : (
                            <XCircle className="w-4 h-4 shrink-0" />
                          )}
                          <span>{cancelingRenewal ? 'Apertura portale...' : 'Annulla rinnovo'}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Dettagli date e importi reali sincronizzati da Stripe in un'unica barra ordinata */}
                  <div className="rounded-2xl bg-slate-950/75 border border-slate-800/90 grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-slate-800/80">
                    <div className="p-4 space-y-1">
                      <span className="text-xs text-slate-400 block">Data di inizio</span>
                      <strong className="text-sm sm:text-base font-bold text-white block tabular-nums">
                        {startDateStr}
                      </strong>
                    </div>

                    <div className="p-4 space-y-1">
                      <span className="text-xs text-slate-400 block">
                        {user.cancelAtPeriodEnd
                          ? 'Attivo fino al'
                          : user.subscriptionStatus === 'trialing'
                            ? 'Fine prova / Primo rinnovo'
                            : 'Prossimo rinnovo'}
                      </span>
                      <strong className="text-sm sm:text-base font-bold text-white block tabular-nums">
                        {user.cancelAtPeriodEnd ? endDateStr : nextChargeDateStr}
                      </strong>
                      {user.cancelAtPeriodEnd && (
                        <span className="text-[11px] text-amber-300 block">
                          Rinnovo automatico annullato
                        </span>
                      )}
                    </div>

                    <div className="p-4 space-y-1">
                      <span className="text-xs text-slate-400 block">Importo prossimo addebito</span>
                      <strong className="text-sm sm:text-base font-bold text-sky-300 block tabular-nums">
                        {nextChargeAmountStr}
                      </strong>
                      {user.cancelAtPeriodEnd && (
                        <span className="text-[11px] text-slate-400 block">
                          Nessun addebito previsto
                        </span>
                      )}
                    </div>
                  </div>

                  {currentPlan === 'monthly' && !user.cancelAtPeriodEnd && user.pendingPlan !== 'annual' && (
                    <div className="p-4 rounded-2xl bg-slate-950/55 border border-slate-800/80 space-y-2.5">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                          <Tag className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                          <span>Codice promozionale sul prossimo rinnovo mensile</span>
                        </span>
                        {user.laptGlutenFreeRedeemed && (
                          <span className="text-[11px] font-bold text-amber-300">
                            Codice promozionale già utilizzato su questo account
                          </span>
                        )}
                      </div>
                      <form onSubmit={handleApplyPromoCode} className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="text"
                          value={promoCodeInput}
                          onChange={(e) => {
                            setPromoCodeInput(e.target.value.toUpperCase());
                            if (promoError) setPromoError(null);
                            if (promoSuccess) setPromoSuccess(null);
                          }}
                          placeholder="Inserisci un codice promozionale per il prossimo rinnovo"
                          maxLength={64}
                          disabled={applyingPromo}
                          className="flex-1 px-3.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white placeholder-slate-500 text-xs font-semibold uppercase tracking-wide focus:outline-none focus:border-sky-400"
                        />
                        <button
                          type="submit"
                          disabled={applyingPromo || !promoCodeInput.trim()}
                          className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs inline-flex items-center justify-center gap-1.5 transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer shrink-0 whitespace-nowrap"
                        >
                          {applyingPromo ? (
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          )}
                          <span>Applica codice</span>
                        </button>
                      </form>
                      {promoError && (
                        <p className="text-xs text-red-400 font-medium">{promoError}</p>
                      )}
                      {promoSuccess && (
                        <p className="text-xs text-emerald-400 font-medium">{promoSuccess}</p>
                      )}
                    </div>
                  )}

                  {user.cancelAtPeriodEnd && !user.pendingPlan && (
                    <div className="p-4 rounded-2xl bg-amber-950/40 border border-amber-500/35 text-xs text-amber-100 leading-relaxed">
                      Il rinnovo automatico è stato disattivato. Il tuo <strong>{formatSubscriptionPlanName(currentPlan)}</strong> resterà attivo fino al <strong className="tabular-nums">{endDateStr}</strong> e non verrà effettuato alcun altro addebito.
                    </div>
                  )}

                  {user.pendingPlan && (
                    <div className="p-4 rounded-2xl bg-slate-950/75 border border-sky-500/35 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                      <div className="space-y-1.5 text-xs">
                        <p className="font-black text-sky-300 text-sm">
                          Cambio piano effettuato con successo!
                        </p>
                        <p className="text-slate-200 leading-relaxed tabular-nums">
                          Alla scadenza del <strong className="text-white">{formatShortPlanLabel(currentPlan)}</strong> (il <strong className="text-white">{formatDateShortIt(user.pendingPlanStartsAt || user.subscriptionPeriodEnd)}</strong>) si attiverà il <strong className="text-sky-300">{formatShortPlanLabel(user.pendingPlan)}</strong>
                          {!user.nextChargeAmountUncertain && typeof user.pendingPlanAmount === 'number' ? (
                            <>
                              , con addebito di <strong className="text-sky-300">{formatCompactEuroCents(user.pendingPlanAmount)}</strong>
                            </>
                          ) : null}
                          .
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={handleCancelScheduledChange}
                        disabled={cancelingPending}
                        className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold text-xs inline-flex items-center gap-1.5 transition-all disabled:opacity-50 shrink-0 cursor-pointer whitespace-nowrap"
                      >
                        {cancelingPending ? (
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <XCircle className="w-3.5 h-3.5 text-amber-400" />
                        )}
                        <span>Annulla cambio programmato</span>
                      </button>
                    </div>
                  )}
                </>
              );
            })()
          ) : user.subscriptionStatus === 'past_due' ||
            user.subscriptionStatus === 'incomplete' ||
            user.subscriptionStatus === 'unpaid' ? (
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3.5">
                <div className="p-3 rounded-2xl bg-amber-500/15 text-amber-400 border border-amber-500/30 shrink-0">
                  <AlertCircle className="w-6 h-6" />
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-bold text-amber-300">
                    Verifica pagamento richiesta
                  </p>
                  <h3 className="text-lg font-black text-white">
                    Pagamento non riuscito ({user.subscriptionStatus})
                  </h3>
                  <p className="text-xs sm:text-sm text-slate-300 leading-relaxed max-w-xl">
                    L&apos;ultimo addebito automatico non è andato a buon fine. Aggiorna il metodo di pagamento nella pagina Abbonamenti per ripristinare l&apos;accesso completo.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('pricing')}
                className="w-full sm:w-auto px-5 py-3 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-xs uppercase tracking-wider shadow-lg inline-flex items-center justify-center gap-2 transition-all cursor-pointer shrink-0 whitespace-nowrap"
              >
                <span>Vai agli Abbonamenti</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div className="flex items-start gap-3.5">
                <div className="p-3 rounded-2xl bg-slate-800/90 text-slate-400 border border-slate-700 shrink-0">
                  <ShieldCheck className="w-6 h-6" />
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-bold text-slate-400">
                    Piano non attivo
                  </p>
                  <h3 className="text-lg font-black text-white">
                    Nessun abbonamento attivo
                  </h3>
                  <p className="text-xs sm:text-sm text-slate-400 leading-relaxed max-w-xl">
                    Scegli il tuo abbonamento Echora per sbloccare tutti gli esercizi, attività e routine guidate!
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('pricing')}
                className="w-full sm:w-auto px-5 py-3 rounded-xl bg-gradient-to-r from-sky-500 to-cyan-500 hover:from-sky-400 hover:to-cyan-400 text-slate-950 font-black text-xs uppercase tracking-wider shadow-lg inline-flex items-center justify-center gap-2 transition-all cursor-pointer shrink-0 whitespace-nowrap"
              >
                <Zap className="w-4 h-4 fill-slate-950" />
                <span>Scegli il tuo abbonamento</span>
              </button>
            </div>
          )}

          {verifyingPortalReturn && (
            <p className="text-xs text-sky-300 font-medium pt-3 border-t border-slate-800/90 flex items-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span>Verifica dello stato aggiornato dell&apos;abbonamento su Stripe in corso...</span>
            </p>
          )}

          {subscriptionNotice && (
            <p className="text-xs text-emerald-400 font-medium pt-3 border-t border-slate-800/90">
              {subscriptionNotice}
            </p>
          )}

          {subscriptionError && (
            <p className="text-xs text-red-400 font-medium pt-3 border-t border-slate-800/90">
              {subscriptionError}
            </p>
          )}
        </div>
      </div>

      {/* Section Header: Monitora i tuoi progressi */}
      <div className="pt-2 pb-1 space-y-1">
        <h2 className="text-xl sm:text-2xl font-black text-white flex items-center gap-2.5">
          <Sparkles className="w-5 h-5 text-sky-400" />
          <span>Monitora i tuoi progressi</span>
        </h2>
        <p className="text-xs sm:text-sm text-slate-400">
          I tuoi traguardi, la continuità negli allenamenti e le statistiche vocali.
        </p>
      </div>

      {/* Gamification Stats Row */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        
        {/* 1. Level & XP Progress Card */}
        <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 shadow-xl flex flex-col justify-between space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="p-2.5 rounded-2xl bg-sky-500/20 text-sky-400 border border-sky-500/30">
                <Trophy className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">Livello Vocale</h3>
                <p className="text-lg font-black text-white">Livello {userLevel}</p>
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-full bg-slate-800 text-sky-300 text-xs font-extrabold border border-slate-700">
              {calculatedXP} XP
            </span>
          </div>

          <div className="space-y-2">
            <div className="flex justify-between text-xs text-slate-400 font-semibold">
              <span>Prossimo Livello</span>
              <span>{currentLevelXP} / {nextLevelXP} XP</span>
            </div>
            <div className="w-full h-3 bg-slate-950 rounded-full overflow-hidden p-0.5 border border-slate-800">
              <div 
                className="h-full rounded-full bg-gradient-to-r from-sky-500 via-cyan-400 to-blue-500 transition-all duration-1000"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <p className="text-[11px] text-slate-500">
              Completa vocalizzi, esercizi di respirazione e test dell'estensione per guadagnare punti XP!
            </p>
          </div>
        </div>

        {/* 2. Giorni di Fila (Streak Counter) */}
        <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 shadow-xl flex flex-col justify-between space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="p-2.5 rounded-2xl bg-sky-500/20 text-sky-400 border border-sky-500/30">
                <Flame className="w-5 h-5 fill-sky-400" />
              </div>
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">Giorni di Fila</h3>
                <p className="text-lg font-black text-white">{streakDays} Giorni Consecutivi</p>
              </div>
            </div>
          </div>

          {/* Weekday indicators */}
          <div className="space-y-1.5">
            <div className="grid grid-cols-7 gap-1 text-center">
              {['L', 'M', 'M', 'G', 'V', 'S', 'D'].map((day, idx) => {
                const isActive = idx < streakDays;
                return (
                  <div key={idx} className="space-y-1">
                    <div className={`py-1.5 rounded-xl text-xs font-black transition-all ${
                      isActive 
                        ? 'bg-gradient-to-b from-sky-400 to-blue-600 text-slate-950 shadow-md scale-105'
                        : 'bg-slate-950 text-slate-600 border border-slate-800'
                    }`}>
                      {day}
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="text-[11px] text-slate-400 text-center pt-1">
              Continua ad allenarti ogni giorno per non azzerare la tua serie!
            </p>
          </div>
        </div>

        {/* 3. Overall Activity Summary */}
        <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 shadow-xl flex flex-col justify-between space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="p-2.5 rounded-2xl bg-sky-500/20 text-sky-400 border border-sky-500/30">
                <Sparkles className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">Attività Totale</h3>
                <p className="text-lg font-black text-white">{totalMinutes} min di canto</p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 pt-1">
            <div className="p-3 rounded-2xl bg-slate-950 border border-slate-800 text-center">
              <span className="text-2xl font-black text-sky-400">{totalExercises}</span>
              <p className="text-[10px] text-slate-400 uppercase font-bold mt-0.5">Esercizi Fatti</p>
            </div>
            <div className="p-3 rounded-2xl bg-slate-950 border border-slate-800 text-center">
              <span className="text-2xl font-black text-sky-400">{totalRecordings}</span>
              <p className="text-[10px] text-slate-400 uppercase font-bold mt-0.5">Memo Audio</p>
            </div>
          </div>
        </div>

      </div>

      {/* Custom Routines Shortcut Section */}
      <div className="bg-slate-900/90 border border-sky-400/50 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6 relative overflow-hidden">
        <div className="absolute top-0 right-0 w-80 h-80 bg-sky-500/10 rounded-full blur-3xl pointer-events-none" />

        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="flex items-center space-x-3.5">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-sky-500 to-cyan-400 flex items-center justify-center shadow-lg shadow-sky-500/20 shrink-0">
              <Sliders className="w-5 h-5 text-slate-950" />
            </div>
            <div>
              <h2 className="text-xl font-black text-white flex items-center gap-2">
                <span>{isEn ? 'My Custom Routines' : 'Le Mie Routine Personalizzate'}</span>
                <span className="text-xs font-extrabold text-sky-400 bg-sky-950/80 px-2.5 py-0.5 rounded-full border border-sky-800/80">
                  {customRoutines.length} {isEn ? 'created' : 'create'}
                </span>
              </h2>
              <p className="text-xs text-slate-400">
                {isEn
                  ? 'Your personalized exercise sequences ready to play in one click.'
                  : 'I tuoi programmi di allenamento creati nel costruttore, pronti per essere avviati in sequenza con 1 click.'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onNavigate('start', 'routine', isEn ? 'User Profile' : 'Profilo Utente')}
            className="px-4 py-2.5 rounded-2xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-sky-300 hover:text-white font-black text-xs flex items-center gap-2 transition-all cursor-pointer shadow-md self-start sm:self-auto hover:scale-105 active:scale-95"
          >
            <Plus className="w-4 h-4 text-sky-400" />
            <span>{isEn ? 'Open Routine Builder' : 'Costruisci Nuova Routine'}</span>
          </button>
        </div>

        {customRoutines.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {customRoutines.map((routine) => {
              const totalMins = (routine.steps || []).reduce((acc: number, s: any) => acc + (s.durationMinutes || 3), 0);
              const categories = Array.from(new Set((routine.steps || []).map((s: any) => s.category).filter(Boolean)));

              return (
                <div
                  key={routine.id}
                  className="bg-slate-950/90 border border-slate-800 hover:border-sky-500/50 rounded-2xl p-5 transition-all space-y-4 shadow-lg flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="font-extrabold text-white text-base flex items-center gap-2">
                        <FolderOpen className="w-4 h-4 text-sky-400 shrink-0" />
                        <span>{routine.name}</span>
                      </h3>
                      <span className="text-[11px] font-black text-sky-300 bg-sky-950/80 px-2 py-0.5 rounded-md border border-sky-800 shrink-0">
                        {routine.steps?.length || 0} {isEn ? 'exercises' : 'esercizi'}
                      </span>
                    </div>

                    {routine.description && (
                      <p className="text-xs text-slate-400 line-clamp-2">{routine.description}</p>
                    )}

                    {/* Exercise Badges */}
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {(routine.steps || []).slice(0, 4).map((step: any, idx: number) => (
                        <span
                          key={idx}
                          className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-slate-900 text-slate-300 border border-slate-800 truncate max-w-[140px]"
                        >
                          {idx + 1}. {step.title}
                        </span>
                      ))}
                      {(routine.steps || []).length > 4 && (
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-slate-900 text-slate-400 border border-slate-800">
                          +{(routine.steps || []).length - 4} altri
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-2 pt-2 border-t border-slate-800/80">
                    <button
                      type="button"
                      onClick={() => handleLaunchCustomRoutine(routine)}
                      className="flex-1 py-2 px-3 rounded-xl bg-gradient-to-r from-sky-500 to-cyan-500 hover:from-sky-400 hover:to-cyan-400 text-slate-950 font-black text-xs flex items-center justify-center gap-1.5 shadow-md shadow-sky-500/20 transition-all cursor-pointer hover:scale-[1.02] active:scale-95"
                    >
                      <Play className="w-3.5 h-3.5 fill-slate-950" />
                      <span>{isEn ? 'Start Routine' : 'Avvia Routine'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setActiveCustomRoutineId(routine.id);
                        onNavigate('start', 'routine', isEn ? 'User Profile' : 'Profilo Utente');
                      }}
                      className="py-2 px-3 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 hover:text-white font-bold text-xs flex items-center justify-center gap-1 transition-all cursor-pointer"
                      title={isEn ? 'Edit in Builder' : 'Modifica nel Costruttore'}
                    >
                      <Edit2 className="w-3.5 h-3.5 text-slate-400" />
                      <span>{isEn ? 'Edit' : 'Modifica'}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="p-6 sm:p-8 rounded-2xl bg-slate-950/70 border border-dashed border-sky-500/30 text-center space-y-3">
            <div className="w-12 h-12 mx-auto rounded-2xl bg-sky-500/10 text-sky-400 flex items-center justify-center border border-sky-500/20">
              <Sliders className="w-6 h-6" />
            </div>
            <div className="space-y-1 max-w-md mx-auto">
              <h4 className="text-sm sm:text-base font-extrabold text-white">
                {isEn ? 'No custom routines created yet' : 'Non hai ancora creato una routine personalizzata'}
              </h4>
              <p className="text-xs text-slate-400">
                {isEn
                  ? 'Build your sequence in the Routine Builder to save your favorite exercises and access them directly from your profile.'
                  : 'Componi la tua sequenza ideale nel Costruttore di Routine: una volta salvata, la troverai come scorciatoia rapida sempre qui nel tuo profilo.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('start', 'routine', isEn ? 'User Profile' : 'Profilo Utente')}
              className="px-5 py-2.5 rounded-2xl bg-gradient-to-r from-sky-500 to-cyan-500 hover:from-sky-400 hover:to-cyan-400 text-slate-950 font-black text-xs inline-flex items-center gap-2 shadow-lg shadow-sky-500/20 transition-all cursor-pointer hover:scale-105 active:scale-95"
            >
              <Plus className="w-4 h-4 text-slate-950" />
              <span>{isEn ? 'Create Your Routine Now' : 'Costruisci la tua Routine Ora'}</span>
            </button>
          </div>
        )}
      </div>

      {/* Vocal Range Progress & High Note Gain Section */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h2 className="text-xl font-black text-white flex items-center gap-2">
              <Mic className="w-5 h-5 text-sky-400" /> Progressi Estensione Vocale
            </h2>
            <p className="text-xs text-slate-400">
              Mappa la tua estensione per verificare se sei riuscito a salire negli acuti e ampliare la tua gamma.
            </p>
          </div>

          <button
            onClick={() => onNavigate('range_test')}
            className="px-4 py-2.5 rounded-2xl bg-gradient-to-r from-sky-500 to-blue-600 hover:from-sky-400 hover:to-blue-500 text-slate-950 font-black text-xs flex items-center gap-2 shadow-lg transition-all cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Fai Test Estensione</span>
          </button>
        </div>

        {vocalProfile ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 items-center">
            <div className="p-5 rounded-2xl bg-slate-950 border border-sky-500/30 text-center space-y-1">
              <span className="text-xs text-sky-300 uppercase font-bold tracking-wider">Registro Vocale</span>
              <p className="text-2xl font-black text-white">{vocalProfile.voiceCategory}</p>
              <p className="text-xs text-slate-400">{vocalProfile.totalSemitones} semitoni totali</p>
            </div>

            <div className="p-5 rounded-2xl bg-slate-950 border border-slate-800 text-center space-y-1">
              <span className="text-xs text-slate-400 uppercase font-bold tracking-wider">Nota Più Bassa - Più Alta</span>
              <p className="text-2xl font-black text-sky-400">
                {vocalProfile.lowestNote} → {vocalProfile.highestNote}
              </p>
              <p className="text-xs text-sky-400 font-bold flex items-center justify-center gap-1">
                <Check className="w-3.5 h-3.5" /> +2 Semitoni guadagnati negli acuti!
              </p>
            </div>

            <div className="p-5 rounded-2xl bg-slate-950 border border-slate-800 text-center space-y-2">
              <span className="text-xs text-slate-400 uppercase font-bold tracking-wider">Ultimo Test</span>
              <p className="text-sm font-bold text-slate-200">{vocalProfile.testedAt}</p>
              <button
                onClick={() => onNavigate('range_test')}
                className="text-xs text-sky-400 hover:text-sky-300 font-bold underline"
              >
                Visualizza dettagli sulla tastiera →
              </button>
            </div>
          </div>
        ) : (
          <div className="p-8 rounded-2xl bg-slate-950 border border-dashed border-slate-800 text-center space-y-4">
            <div className="w-12 h-12 mx-auto rounded-full bg-sky-950/60 text-sky-400 flex items-center justify-center">
              <Mic className="w-6 h-6" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-extrabold text-white">Non hai ancora mappato la tua estensione vocale</p>
              <p className="text-xs text-slate-400 max-w-md mx-auto">
                Esegui il test interattivo di 2 minuti per scoprire il tuo tipo di voce (Soprano, Tenore, Baritono) e salvare la tua estensione.
              </p>
            </div>
            <button
              onClick={() => onNavigate('range_test')}
              className="px-5 py-2.5 rounded-2xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-black text-xs inline-flex items-center gap-2 transition-all shadow-md cursor-pointer"
            >
              <span>Avvia Test Ora</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>

      {/* Achievements & Badges Grid (Gamification) */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 border-b border-slate-800 pb-4">
          <div>
            <h2 className="text-xl font-black text-white flex items-center gap-2">
              <Award className="w-5 h-5 text-sky-400" /> Achievements e Trofei Sbloccati
            </h2>
            <p className="text-xs text-slate-400">
              Sblocca tutti i trofei completando esercizi, registrando le tue performance e mantenendo la tua serie di giorni.
            </p>
          </div>

          <span className="px-3 py-1 rounded-full bg-sky-500/20 text-sky-300 border border-sky-400/30 text-xs font-black">
            {unlockedCount} / {badges.length} Sbloccati
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {badges.map((badge) => {
            const Icon = badge.icon;
            return (
              <div
                key={badge.id}
                className={`p-5 rounded-2xl border transition-all flex flex-col justify-between space-y-4 relative overflow-hidden ${
                  badge.unlocked
                    ? 'bg-slate-900 border-sky-500/40 shadow-xl shadow-sky-500/5 hover:border-sky-400'
                    : 'bg-slate-950/60 border-slate-800/80 opacity-70 hover:opacity-90'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className={`w-12 h-12 rounded-2xl bg-gradient-to-tr ${badge.color} p-3 flex items-center justify-center text-slate-950 shadow-md shrink-0`}>
                    <Icon className="w-6 h-6 stroke-[2.5]" />
                  </div>

                  {badge.unlocked ? (
                    <span className="px-2.5 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-400/40 text-[10px] font-black uppercase tracking-wider flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3 text-sky-400" /> Sbloccato
                    </span>
                  ) : (
                    <span className="px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-400 text-[10px] font-bold">
                      Bloccato
                    </span>
                  )}
                </div>

                <div className="space-y-1">
                  <h3 className="text-sm font-black text-white">{badge.title}</h3>
                  <p className="text-xs text-slate-400 leading-relaxed">{badge.description}</p>
                </div>

                {/* Progress bar for locked badges */}
                {!badge.unlocked && (
                  <div className="space-y-1 pt-2 border-t border-slate-800/60">
                    <div className="flex justify-between text-[10px] text-slate-500 font-bold">
                      <span>Avanzamento</span>
                      <span>{Math.round(badge.progress)}%</span>
                    </div>
                    <div className="w-full h-1.5 bg-slate-950 rounded-full overflow-hidden p-0.5 border border-slate-800">
                      <div 
                        className="h-full rounded-full bg-slate-600 transition-all"
                        style={{ width: `${badge.progress}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <SimulatedInboxModal
        isOpen={isInboxModalOpen}
        onClose={() => setIsInboxModalOpen(false)}
      />

      <PlanSwitchConfirmModal
        isOpen={Boolean(confirmSwitchTarget)}
        currentPlan={user.subscriptionPlan}
        targetPlan={confirmSwitchTarget || 'annual'}
        currentPeriodEnd={user.subscriptionPeriodEnd}
        hasActiveDiscountOrUncertain={Boolean(
          user.nextChargeAmountUncertain ||
          (typeof user.nextChargeAmount === 'number' &&
            !user.pendingPlan &&
            ((user.subscriptionPlan === 'monthly' && user.nextChargeAmount < 500) ||
              (user.subscriptionPlan === 'annual' && user.nextChargeAmount < 5000)))
        )}
        isSubmitting={switchingPlan}
        onConfirm={handleConfirmPlanSwitch}
        onClose={() => setConfirmSwitchTarget(null)}
      />

    </div>
  );
};
