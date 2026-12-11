import React, { useEffect, useState } from 'react';
import { Check, Clock3, Copy, KeyRound, ShieldCheck, X } from 'lucide-react';

interface RecoveryOtpModalProps {
  isOpen: boolean;
  cafeName: string;
  otp: string;
  onClose: () => void;
}

export const RecoveryOtpModal: React.FC<RecoveryOtpModalProps> = ({
  isOpen,
  cafeName,
  otp,
  onClose,
}) => {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (isOpen) setCopied(false);
  }, [isOpen, otp]);

  if (!isOpen) return null;

  const copyOtp = async () => {
    try {
      await navigator.clipboard.writeText(otp);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="recovery-otp-title"
        className="w-full max-w-md overflow-hidden rounded-2xl border border-purple-400/20 bg-neutral-950 shadow-[0_24px_100px_rgba(0,0,0,0.65)]"
      >
        <div className="relative border-b border-neutral-800 bg-gradient-to-br from-purple-950/70 via-neutral-950 to-neutral-950 px-6 pb-5 pt-6">
          <button
            type="button"
            onClick={onClose}
            aria-label="Close recovery OTP dialog"
            className="absolute right-4 top-4 rounded-lg p-2 text-neutral-400 transition hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
          <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-xl border border-emerald-400/20 bg-emerald-400/10 text-emerald-300">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-purple-300">Airavoto secure recovery</p>
          <h2 id="recovery-otp-title" className="mt-1 text-xl font-bold text-white">Recovery OTP</h2>
          <p className="mt-1 text-sm text-neutral-400">One-time code for <span className="font-medium text-neutral-200">{cafeName}</span></p>
        </div>

        <div className="px-6 py-6">
          <div className="rounded-xl border border-purple-400/25 bg-purple-500/[0.07] px-5 py-5 text-center">
            <div className="mb-2 flex items-center justify-center gap-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-purple-200/70">
              <KeyRound className="h-3.5 w-3.5" />
              Enter this code in the POS
            </div>
            <div aria-label={`Recovery OTP ${otp}`} className="select-all font-mono text-4xl font-bold tracking-[0.28em] text-white sm:text-5xl">
              {otp}
            </div>
          </div>

          <div className="mt-4 flex items-start gap-3 rounded-lg border border-amber-400/15 bg-amber-400/[0.06] p-3 text-xs leading-5 text-amber-100/80">
            <Clock3 className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
            <p>Temporary login expires in 30 days or after one successful recovery login. The OTP is sensitive—share it only with the café administrator.</p>
          </div>

          <div className="mt-5 flex gap-3">
            <button
              type="button"
              onClick={copyOtp}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-purple-400/30 bg-purple-500/10 px-4 py-2.5 text-sm font-semibold text-purple-100 transition hover:bg-purple-500/20"
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {copied ? 'Copied' : 'Copy OTP'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-lg bg-purple-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-purple-500 focus:outline-none focus:ring-2 focus:ring-purple-300/60"
            >
              Done
            </button>
          </div>
        </div>
      </section>
    </div>
  );
};
