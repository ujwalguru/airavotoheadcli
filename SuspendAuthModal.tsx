import React, { useState } from 'react';
import { ShieldAlert, X, KeyRound } from 'lucide-react';
import { Cafe } from '../types';

interface SuspendAuthModalProps {
  cafe: Cafe | null;
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (cafe: Cafe, credentials: { username: string; password: string; otp: string }) => Promise<void>;
  action?: 'suspend' | 'delete' | 'reset';
  temporaryLoginEnabled?: boolean;
  bulkCount?: number;
}

export const SuspendAuthModal: React.FC<SuspendAuthModalProps> = ({
  cafe,
  isOpen,
  onClose,
  onConfirm,
  action = 'suspend',
  temporaryLoginEnabled = false,
  bulkCount,
}) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen || !cafe) return null;
  const isDelete = action === 'delete';
  const isReset = action === 'reset';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    
    // We can do a quick check against the backend login or hardcode for demo purposes, 
    // but the best way is to try logging in with the provided credentials.
    // Let's call /api/admin/login to verify the credentials.
    setLoading(true);
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, otp }),
      });
      const data = await res.json();
      
      if (!res.ok || !data.success) {
        throw new Error(data.message || 'Invalid admin credentials');
      }
      
      // If successful, proceed with suspension
      await onConfirm(cafe, { username, password, otp });
      
      // Reset and close
      setUsername('');
      setPassword('');
      setOtp('');
      onClose();
    } catch (err: any) {
      setError(err.message || 'Authentication failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="bg-neutral-900 border border-neutral-800 rounded-xl w-full max-w-md shadow-2xl overflow-hidden flex flex-col">
        <div className="p-5 border-b border-neutral-800 flex items-center justify-between bg-black/40">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-rose-500/10 flex items-center justify-center">
              <ShieldAlert className="w-5 h-5 text-rose-500" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-white">Authorization Required</h2>
              <p className="text-xs text-neutral-400">{isDelete && bulkCount ? `Delete ${bulkCount} Cafes` : `${isDelete ? 'Delete' : isReset ? `${temporaryLoginEnabled ? 'Disable temporary POS login for' : 'Enable temporary POS login for'}` : 'Suspend'} Cafe #${cafe.id}`}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-neutral-500 hover:text-white transition-colors p-1"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6">
          <p className="text-sm text-neutral-300 mb-6 leading-relaxed">
            You are about to {isDelete ? 'permanently delete' : isReset ? (temporaryLoginEnabled ? 'disable the temporary POS recovery login for' : 'enable a temporary POS recovery login for') : 'suspend'} {bulkCount ? <strong className="text-white">{bulkCount} selected cafes</strong> : <strong className="text-white">{cafe.cafe_name}</strong>}.
            {isDelete ? 'This removes the cafe records and stored live-monitor data and cannot be undone.' : isReset ? (temporaryLoginEnabled ? 'This immediately disables admin / admin123 recovery for this cafe.' : 'This enables the admin / admin123 recovery login until you disable it. A successful POS login requires the local admin to set a new password. The generated recovery OTP is shown here in the admin panel and under Forgot password? on the POS login screen so the cafe owner can share the same code with your team.') : 'This will immediately revoke their API access.'} Please confirm your admin credentials and OTP to proceed.
          </p>

          {error && (
            <div className="mb-4 p-3 rounded-lg bg-rose-500/10 border border-rose-500/20 text-rose-500 text-sm">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-neutral-400 uppercase tracking-wider mb-2">
                Admin Username
              </label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full px-3 py-2 bg-black border border-neutral-800 rounded-md text-white placeholder-neutral-600 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500 text-sm transition"
                placeholder="admin"
                required
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-neutral-400 uppercase tracking-wider mb-2">
                Admin Password
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-3 py-2 bg-black border border-neutral-800 rounded-md text-white placeholder-neutral-600 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500 text-sm transition"
                placeholder="••••••••"
                required
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-neutral-400 uppercase tracking-wider mb-2">
                Security OTP
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  value={otp}
                  onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  className="w-full pl-9 pr-3 py-2 bg-black border border-neutral-800 rounded-md text-white placeholder-neutral-600 focus:outline-none focus:border-purple-500 focus:ring-1 focus:ring-purple-500 text-sm transition"
                  placeholder="Enter 6-digit OTP"
                  required
                />
              </div>
            </div>

            <div className="pt-4 flex gap-3">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 px-4 py-2 bg-neutral-800 hover:bg-neutral-700 text-white rounded-md text-sm font-medium transition"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={loading}
                className="flex-1 px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white rounded-md text-sm font-medium transition flex items-center justify-center gap-2 disabled:opacity-70"
              >
                {loading ? (
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  isDelete ? 'Delete Cafe' : isReset ? (temporaryLoginEnabled ? 'Disable Recovery Login' : 'Enable Recovery Login') : 'Suspend Cafe'
                )}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
