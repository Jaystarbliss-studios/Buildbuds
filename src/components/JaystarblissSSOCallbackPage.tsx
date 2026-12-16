import React, { useEffect, useRef, useState } from 'react';
import {
  ShieldCheck,
  AlertCircle,
  Loader2,
  ArrowRight,
  RefreshCw,
  Link2,
} from 'lucide-react';
import { BrandLogo } from './BrandLogo.tsx';
import {
  completeJaystarblissSsoExchange,
  SsoIdentityLinkRequiredError,
} from '../utils/ecosystemClient.ts';
import type { BuilderProfile, User } from '../firebase.ts';

interface JaystarblissSSOCallbackPageProps {
  onSuccess: (profile: BuilderProfile, user: User, returnTo: string) => void;
  onNavigate: (path: string) => void;
}

export const JaystarblissSSOCallbackPage: React.FC<JaystarblissSSOCallbackPageProps> = ({
  onSuccess,
  onNavigate,
}) => {
  const [status, setStatus] = useState<'exchanging' | 'success' | 'link_required' | 'error'>(
    'exchanging'
  );
  const [message, setMessage] = useState(
    'Verifying your Jaystarbliss Studios single sign-on code...'
  );
  const [linkingUrl, setLinkingUrl] = useState('/student-access');
  const [entitlementNote, setEntitlementNote] = useState<string | null>(null);
  const hasRunRef = useRef(false);

  useEffect(() => {
    if (hasRunRef.current) return;
    hasRunRef.current = true;

    const params = new URLSearchParams(window.location.search);
    const code = (params.get('code') || '').trim();
    const state = (params.get('state') || '').trim();
    const nonce = (params.get('nonce') || '').trim();
    const errorParam = (params.get('error_description') || params.get('error') || '').trim();

    // Immediately scrub single-use auth code, state, and nonce from browser URL & history
    try {
      window.history.replaceState({}, '', '/auth/jaystarbliss/callback');
    } catch {
      // Ignore history restriction
    }

    if (errorParam) {
      setStatus('error');
      setMessage(`Jaystarbliss Studios sign-in did not complete: ${errorParam}`);
      return;
    }

    if (!code || !state) {
      setStatus('error');
      setMessage(
        'Missing sign-in authorization code or state parameter. Please start sign-in from Jaystarbliss Studios or Build Buds again.'
      );
      return;
    }

    completeJaystarblissSsoExchange(code, state, nonce || undefined)
      .then((res) => {
        setStatus('success');
        setMessage(`Welcome back, ${res.profile.displayName}! Your Build Buds session is ready.`);
        if (!res.privateHubAccess) {
          setEntitlementNote(
            'You are signed into Build Buds Community. Student publishing and Private Hub posting require an active Jaystarbliss Private Hub membership.'
          );
        }
        setTimeout(() => {
          onSuccess(res.profile, res.user, res.returnTo);
        }, 700);
      })
      .catch((err: unknown) => {
        if (err instanceof SsoIdentityLinkRequiredError) {
          setStatus('link_required');
          setLinkingUrl(err.linkingUrl || '/student-access');
          setMessage(err.message);
          return;
        }
        setStatus('error');
        setMessage(
          err instanceof Error
            ? err.message
            : 'Could not verify your Jaystarbliss Studios SSO handoff. Please try signing in again.'
        );
      });
  }, [onSuccess]);

  return (
    <div className="min-h-screen bg-[#06060c] text-white flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-3xl border-2 border-white/20 bg-[#10121e] p-8 text-center shadow-2xl space-y-5">
        <div className="flex justify-center">
          <BrandLogo size="md" />
        </div>

        {status === 'exchanging' && (
          <div className="space-y-3 py-2">
            <div className="w-14 h-14 mx-auto rounded-2xl bg-[#FFF025] border-2 border-black flex items-center justify-center">
              <Loader2 className="w-7 h-7 text-black animate-spin" />
            </div>
            <h1 className="font-chewy text-3xl text-[#FFF025]">Signing You Into Build Buds</h1>
            <p className="text-sm text-white/75 leading-relaxed">{message}</p>
          </div>
        )}

        {status === 'success' && (
          <div className="space-y-3 py-2">
            <div className="w-14 h-14 mx-auto rounded-2xl bg-emerald-400 border-2 border-black flex items-center justify-center">
              <ShieldCheck className="w-7 h-7 text-black" />
            </div>
            <h1 className="font-chewy text-3xl text-emerald-300">SSO Verified</h1>
            <p className="text-sm text-white/85 leading-relaxed">{message}</p>
            {entitlementNote && (
              <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-400/30 text-xs text-amber-200 text-left">
                {entitlementNote}
              </div>
            )}
          </div>
        )}

        {status === 'link_required' && (
          <div className="space-y-4 py-2">
            <div className="w-14 h-14 mx-auto rounded-2xl bg-[#FFF025]/20 border-2 border-[#FFF025] flex items-center justify-center">
              <Link2 className="w-7 h-7 text-[#FFF025]" />
            </div>
            <h1 className="font-chewy text-3xl text-[#FFF025]">Account Linking Required</h1>
            <p className="text-sm text-white/80 leading-relaxed">{message}</p>
            <div className="p-3 rounded-xl bg-white/[0.04] border border-white/10 text-xs text-white/70 text-left leading-relaxed">
              For student safety, Build Buds never guesses accounts by email or creates duplicate
              accounts during SSO. Sign in with your normal Build Buds account and ask an
              administrator to complete two-sided identity linking with Jaystarbliss Studios.
            </div>
            <div className="flex flex-col sm:flex-row gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => onNavigate(linkingUrl)}
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#FFF025] text-black font-black text-xs border-2 border-black cursor-pointer"
              >
                <Link2 className="w-3.5 h-3.5" />
                <span>Go to Student Linking</span>
              </button>
              <button
                type="button"
                onClick={() => onNavigate('/login')}
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white font-bold text-xs border border-white/20 cursor-pointer"
              >
                <span>Build Buds Sign In</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {status === 'error' && (
          <div className="space-y-4 py-2">
            <div className="w-14 h-14 mx-auto rounded-2xl bg-rose-500/20 border-2 border-rose-500 flex items-center justify-center">
              <AlertCircle className="w-7 h-7 text-rose-400" />
            </div>
            <h1 className="font-chewy text-3xl text-rose-300">Sign-In Could Not Complete</h1>
            <p className="text-sm text-white/80 leading-relaxed">{message}</p>
            <div className="flex flex-col sm:flex-row gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => onNavigate('/login')}
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#FFF025] text-black font-black text-xs border-2 border-black cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Try Sign In Again</span>
              </button>
              <button
                type="button"
                onClick={() => onNavigate('/community')}
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white font-bold text-xs border border-white/20 cursor-pointer"
              >
                <span>Browse Community</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
