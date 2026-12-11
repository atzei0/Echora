import React from 'react';
import { Calendar, AlertTriangle, CheckCircle2, RefreshCw, X, ShieldCheck } from 'lucide-react';

export const formatSubscriptionPlanName = (plan?: string | null): string => {
  if (plan === 'monthly') return 'Abbonamento Echora — Mensile';
  if (plan === 'annual') return 'Abbonamento Echora — Annuale';
  if (plan === 'quarterly') return 'Abbonamento Echora — Trimestrale';
  if (plan === 'trial') return 'Abbonamento Echora — Prova';
  if (plan === 'coach_unlimited') return 'Accesso Coach Autorizzato';
  return 'Abbonamento Echora';
};

export const formatPlanPriceLabel = (plan?: string | null): string => {
  if (plan === 'monthly') return '5,00 € / mese';
  if (plan === 'annual') return '50,00 € / anno';
  if (plan === 'quarterly') return '45,00 € / 3 mesi';
  return '—';
};

export const formatEuroCents = (cents?: number | null): string => {
  if (typeof cents !== 'number' || Number.isNaN(cents)) return '—';
  return (cents / 100).toLocaleString('it-IT', {
    style: 'currency',
    currency: 'EUR',
  });
};

export const formatDateIt = (iso?: string | null): string => {
  if (!iso) return 'Non disponibile';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Non disponibile';
  return d.toLocaleDateString('it-IT', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Europe/Rome',
  });
};

export const formatDateShortIt = (iso?: string | null): string => {
  if (!iso) return 'Non disponibile';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Non disponibile';
  const parts = new Intl.DateTimeFormat('it-IT', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    timeZone: 'Europe/Rome',
  }).formatToParts(d);
  const day = parts.find((p) => p.type === 'day')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const year = parts.find((p) => p.type === 'year')?.value;
  if (!day || !month || !year) return formatDateIt(iso);
  return `${day}.${month}.${year}`;
};

export const formatShortPlanLabel = (plan?: string | null): string => {
  if (plan === 'monthly') return 'piano mensile';
  if (plan === 'annual') return 'piano annuale';
  if (plan === 'quarterly') return 'piano trimestrale';
  if (plan === 'trial') return 'piano di prova';
  return 'piano attuale';
};

export const formatCompactEuroCents = (cents?: number | null): string => {
  if (typeof cents !== 'number' || Number.isNaN(cents)) return '—';
  if (cents % 100 === 0) {
    return `${Math.round(cents / 100)} €`;
  }
  return formatEuroCents(cents);
};

interface PlanSwitchConfirmModalProps {
  isOpen: boolean;
  currentPlan?: string | null;
  targetPlan: 'monthly' | 'annual';
  currentPeriodEnd?: string | null;
  hasActiveDiscountOrUncertain?: boolean;
  isSubmitting: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export const PlanSwitchConfirmModal: React.FC<PlanSwitchConfirmModalProps> = ({
  isOpen,
  currentPlan,
  targetPlan,
  currentPeriodEnd,
  hasActiveDiscountOrUncertain = false,
  isSubmitting,
  onConfirm,
  onClose,
}) => {
  if (!isOpen) return null;

  const endDateStr = formatDateIt(currentPeriodEnd);
  const targetAmountStr = hasActiveDiscountOrUncertain
    ? 'Importo da verificare (eventuale sconto ricorrente applicato)'
    : targetPlan === 'annual'
      ? '50,00 €'
      : '5,00 €';
  const targetPriceSummary = hasActiveDiscountOrUncertain
    ? 'Importo da verificare (listino ' + (targetPlan === 'annual' ? '50,00 € / anno' : '5,00 € / mese') + ')'
    : targetPlan === 'annual'
      ? '50,00 € / anno'
      : '5,00 € / mese';

  const isMonthlyCurrent = currentPlan === 'monthly';
  const isAnnualCurrent = currentPlan === 'annual';
  const isLegacyCurrent = !isMonthlyCurrent && !isAnnualCurrent;

  const isMonthlyTarget = targetPlan === 'monthly';
  const isAnnualTarget = targetPlan === 'annual';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-md"
      onClick={() => !isSubmitting && onClose()}
    >
      <div
        className="relative w-full max-w-xl max-h-[90vh] overflow-y-auto bg-slate-900 border border-slate-700/90 rounded-3xl p-5 sm:p-8 shadow-2xl text-slate-100 space-y-5"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          disabled={isSubmitting}
          className="absolute top-4 right-4 p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition-colors disabled:opacity-50 cursor-pointer"
          aria-label="Chiudi finestra"
        >
          <X className="w-5 h-5" />
        </button>

        {/* Header */}
        <div className="flex items-start gap-3.5 pr-8">
          <div className="w-11 h-11 rounded-2xl bg-sky-500/15 border border-sky-400/35 flex items-center justify-center text-sky-300 shrink-0">
            <Calendar className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <h3 className="text-xl font-black text-white">
              Cambia piano
            </h3>
            <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
              Confronta le opzioni e conferma il passaggio. Il nuovo piano si attiva solo alla scadenza del periodo già pagato.
            </p>
          </div>
        </div>

        {/* Legacy plan banner when current plan is neither monthly nor annual */}
        {isLegacyCurrent && currentPlan && (
          <div className="px-4 py-2.5 rounded-xl bg-slate-950/75 border border-slate-800 text-xs text-slate-300 flex flex-wrap items-center justify-between gap-2">
            <span>
              Piano attuale attivo: <strong className="text-white">{formatSubscriptionPlanName(currentPlan)}</strong>
            </span>
            <span className="text-slate-400 tabular-nums">
              Attivo fino al <strong className="text-white">{endDateStr}</strong>
            </span>
          </div>
        )}

        {/* Side-by-side comparison: Mensile vs Annuale */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          {/* Piano Mensile */}
          <div
            className={`rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3 border transition-colors ${
              isMonthlyTarget
                ? 'bg-sky-950/35 border-sky-400/70'
                : isMonthlyCurrent
                  ? 'bg-slate-950/85 border-emerald-500/45'
                  : 'bg-slate-950/60 border-slate-800'
            }`}
          >
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 min-h-[20px]">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
                  Mensile
                </span>
                {isMonthlyCurrent ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-400">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>Piano attuale</span>
                  </span>
                ) : isMonthlyTarget ? (
                  <span className="text-[11px] font-bold text-sky-300">
                    Nuovo piano
                  </span>
                ) : null}
              </div>

              <div className="flex items-baseline gap-1 tabular-nums">
                <span className="text-2xl sm:text-3xl font-black text-white">5,00 €</span>
                <span className="text-xs text-slate-400 font-semibold">/ mese</span>
              </div>

              <ul className="space-y-1 text-xs text-slate-300 leading-relaxed pt-1">
                <li>• Rinnovo ogni mese</li>
                <li>• Flessibile, disdici quando vuoi</li>
              </ul>
            </div>

            <div className="pt-2.5 border-t border-slate-800/80 text-[11px] tabular-nums">
              {isMonthlyCurrent ? (
                <span className="text-slate-400">
                  Resta attivo fino al <strong className="text-white">{endDateStr}</strong>
                </span>
              ) : isMonthlyTarget ? (
                <span className="text-sky-300 font-semibold">
                  Attivazione dal <strong>{endDateStr}</strong>
                </span>
              ) : null}
            </div>
          </div>

          {/* Piano Annuale */}
          <div
            className={`rounded-2xl p-4 sm:p-5 flex flex-col justify-between space-y-3 border transition-colors ${
              isAnnualTarget
                ? 'bg-sky-950/35 border-sky-400/70'
                : isAnnualCurrent
                  ? 'bg-slate-950/85 border-emerald-500/45'
                  : 'bg-slate-950/60 border-slate-800'
            }`}
          >
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 min-h-[20px]">
                <span className="text-xs font-bold uppercase tracking-wider text-sky-300">
                  Annuale
                </span>
                {isAnnualCurrent ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-400">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>Piano attuale</span>
                  </span>
                ) : isAnnualTarget ? (
                  <span className="text-[11px] font-bold text-sky-300">
                    Nuovo piano
                  </span>
                ) : null}
              </div>

              <div className="flex items-baseline gap-1 tabular-nums">
                <span className="text-2xl sm:text-3xl font-black text-white">50,00 €</span>
                <span className="text-xs text-sky-300 font-semibold">/ anno</span>
              </div>

              <ul className="space-y-1 text-xs text-slate-300 leading-relaxed pt-1">
                <li>• Rinnovo ogni anno</li>
                <li className="text-sky-200 font-semibold">• 2 mesi a 0 € rispetto al mensile</li>
              </ul>
            </div>

            <div className="pt-2.5 border-t border-slate-800/80 text-[11px] tabular-nums">
              {isAnnualCurrent ? (
                <span className="text-slate-400">
                  Resta attivo fino al <strong className="text-white">{endDateStr}</strong>
                </span>
              ) : isAnnualTarget ? (
                <span className="text-sky-300 font-semibold">
                  Attivazione dal <strong>{endDateStr}</strong>
                </span>
              ) : null}
            </div>
          </div>
        </div>

        {/* Riepilogo condizioni di passaggio senza ripetizioni */}
        <div className="rounded-2xl bg-slate-950/75 border border-slate-800 divide-y divide-slate-800/80 text-xs">
          <div className="px-4 py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-400">Data cambio e primo addebito</span>
            <strong className="text-white tabular-nums text-right">{endDateStr}</strong>
          </div>
          <div className="px-4 py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-400">Importo alla scadenza</span>
            <strong className="text-sky-300 tabular-nums text-right">{targetPriceSummary}</strong>
          </div>
          <div className="px-4 py-2.5 flex items-center justify-between gap-3">
            <span className="text-slate-400">Addebito immediato oggi</span>
            <strong className="text-emerald-400 tabular-nums text-right">0,00 €</strong>
          </div>
        </div>

        <p className="text-[11px] text-slate-400 leading-relaxed px-1">
          Non verrà creato un secondo abbonamento: fino al <strong className="text-slate-200 tabular-nums">{endDateStr}</strong> continui a usare {formatSubscriptionPlanName(currentPlan)}, poi passerai automaticamente al piano {targetPlan === 'annual' ? 'annuale' : 'mensile'} ({targetAmountStr}).
        </p>

        {/* Actions */}
        <div className="flex flex-col-reverse sm:flex-row gap-2.5 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="flex-1 py-3 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold text-xs transition-colors disabled:opacity-50 cursor-pointer"
          >
            Annulla
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={isSubmitting}
            className="flex-1 py-3 px-4 rounded-xl bg-gradient-to-r from-sky-500 to-cyan-500 hover:from-sky-400 hover:to-cyan-400 text-slate-950 font-black text-xs inline-flex items-center justify-center gap-2 shadow-lg transition-all disabled:opacity-50 cursor-pointer"
          >
            {isSubmitting ? (
              <RefreshCw className="w-4 h-4 animate-spin" />
            ) : (
              <ShieldCheck className="w-4 h-4" />
            )}
            <span>Conferma cambio piano</span>
          </button>
        </div>
      </div>
    </div>
  );
};

interface CancelRenewalConfirmModalProps {
  isOpen: boolean;
  currentPlan?: string | null;
  currentPeriodEnd?: string | null;
  isSubmitting: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export const CancelRenewalConfirmModal: React.FC<CancelRenewalConfirmModalProps> = ({
  isOpen,
  currentPlan,
  currentPeriodEnd,
  isSubmitting,
  onConfirm,
  onClose,
}) => {
  if (!isOpen) return null;

  const endDateStr = formatDateIt(currentPeriodEnd);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-md"
      onClick={() => !isSubmitting && onClose()}
    >
      <div
        className="relative w-full max-w-md bg-slate-900 border border-amber-400/50 rounded-3xl p-6 sm:p-8 shadow-2xl text-slate-100 space-y-5"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          disabled={isSubmitting}
          className="absolute top-4 right-4 p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition-colors disabled:opacity-50 cursor-pointer"
          aria-label="Chiudi finestra"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="flex items-start gap-3.5 pr-8">
          <div className="w-11 h-11 rounded-2xl bg-amber-500/15 border border-amber-400/35 flex items-center justify-center text-amber-300 shrink-0">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-xl font-black text-white">
              Conferma Annullamento Rinnovo
            </h3>
            <p className="text-xs text-slate-300 mt-1">
              Stai per disattivare il rinnovo automatico per <strong>{formatSubscriptionPlanName(currentPlan)}</strong>.
            </p>
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-slate-950/75 border border-slate-800 space-y-2 text-xs text-slate-300 leading-relaxed">
          <p>
            • Il tuo abbonamento e tutte le funzionalità incluse resteranno regolarmente attivi fino al <strong className="text-white tabular-nums">{endDateStr}</strong>.
          </p>
          <p>
            • Alla data del <strong className="text-white tabular-nums">{endDateStr}</strong> l&apos;abbonamento terminerà automaticamente.
          </p>
          <p>
            • <strong className="text-emerald-300">Nessun altro addebito verrà effettuato.</strong>
          </p>
        </div>

        <div className="flex flex-col-reverse sm:flex-row gap-2.5 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="flex-1 py-3 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold text-xs transition-colors disabled:opacity-50 cursor-pointer"
          >
            Mantieni rinnovo
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={isSubmitting}
            className="flex-1 py-3 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs inline-flex items-center justify-center gap-2 shadow-lg transition-all disabled:opacity-50 cursor-pointer"
          >
            {isSubmitting ? <RefreshCw className="w-4 h-4 animate-spin" /> : null}
            <span>Conferma annullamento</span>
          </button>
        </div>
      </div>
    </div>
  );
};
