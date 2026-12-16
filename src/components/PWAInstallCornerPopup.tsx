import React, { useEffect, useState } from 'react';
import { Download, X, Smartphone, Monitor, ArrowRight, Rocket } from 'lucide-react';
import { useTheme } from '../utils/themeContext.tsx';
import {
  usePWAInstall,
  hasDismissedInstallPopup,
  persistInstallPopupDismissed,
  shouldShowInstallCornerPopup,
} from '../utils/usePWAInstall.ts';

interface PWAInstallCornerPopupProps {
  isStandaloneAppMode: boolean;
  onLaunchAppMode?: () => void;
}

export const PWAInstallCornerPopup: React.FC<PWAInstallCornerPopupProps> = ({
  isStandaloneAppMode,
  onLaunchAppMode,
}) => {
  const { isDark } = useTheme();
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();

  const [isDismissed, setIsDismissed] = useState<boolean>(() => hasDismissedInstallPopup());
  const [hasEntered, setHasEntered] = useState(false);
  const [showBrowserGuide, setShowBrowserGuide] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [bannerImgFailed, setBannerImgFailed] = useState(false);
  const [iconImgFailed, setIconImgFailed] = useState(false);

  const visible = shouldShowInstallCornerPopup({
    isLandingPage: true,
    isStandaloneAppMode,
    isInstalled,
    isDismissed,
  });

  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => {
      setHasEntered(true);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [visible]);

  useEffect(() => {
    if (isInstalled && !isDismissed) {
      persistInstallPopupDismissed();
      setIsDismissed(true);
    }
  }, [isInstalled, isDismissed]);

  if (!visible) {
    return null;
  }

  const handleDismiss = () => {
    persistInstallPopupDismissed();
    setIsDismissed(true);
  };

  const handleInstallClick = async () => {
    if (isInstallable) {
      setIsInstalling(true);
      try {
        const accepted = await install();
        if (accepted) {
          persistInstallPopupDismissed();
          setIsDismissed(true);
          onLaunchAppMode?.();
        }
      } finally {
        setIsInstalling(false);
      }
      return;
    }

    setShowBrowserGuide((prev) => !prev);
  };

  return (
    <aside
      role="dialog"
      aria-label="Install Build Buds application reminder"
      className={`fixed bottom-3 left-3 right-3 sm:left-auto sm:bottom-5 sm:right-5 z-40 sm:w-[356px] transition-all duration-300 ${
        hasEntered ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4 pointer-events-none'
      }`}
    >
      <div
        className={`relative overflow-hidden rounded-3xl border-2 transition-colors ${
          isDark
            ? 'bg-[#10101f] border-white/25 text-white shadow-[0_18px_45px_rgba(0,0,0,0.65)]'
            : 'bg-white border-black text-slate-900 brand-shadow'
        }`}
      >
        {/* Top Visual Preview Strip */}
        <div className="relative h-28 w-full overflow-hidden bg-[#06060c] border-b-2 border-black/80">
          {!bannerImgFailed ? (
            <img
              src="/og-buildbuds.png"
              alt="Build Buds Community preview"
              referrerPolicy="no-referrer"
              onError={() => setBannerImgFailed(true)}
              className="w-full h-full object-cover object-left"
            />
          ) : (
            <div className="w-full h-full bg-gradient-to-br from-[#0e0f24] via-[#1c1030] to-[#B11469]/40 flex items-center px-4">
              <div className="flex items-center gap-2 text-[#FFF025] font-chewy text-2xl">
                <Rocket className="w-5 h-5" />
                <span>Build Buds</span>
              </div>
            </div>
          )}

          {/* Subtle gradient scrim for icon & dismiss button legibility */}
          <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-black/30 pointer-events-none" />

          {/* Dismiss X button */}
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Dismiss install reminder"
            title="Dismiss"
            className="absolute top-2.5 right-2.5 w-8 h-8 rounded-full bg-black/75 hover:bg-black text-white border border-white/25 flex items-center justify-center cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" />
          </button>

          {/* App Icon + Brand Lockup at bottom-left of banner */}
          <div className="absolute bottom-2.5 left-3.5 right-12 flex items-center gap-2.5">
            {!iconImgFailed ? (
              <img
                src="/pwa-192x192.png"
                alt="Build Buds App Icon"
                referrerPolicy="no-referrer"
                onError={() => setIconImgFailed(true)}
                className="w-11 h-11 rounded-2xl border-2 border-[#FFF025] bg-[#06060c] object-cover shadow-md shrink-0"
              />
            ) : (
              <div className="w-11 h-11 rounded-2xl border-2 border-[#FFF025] bg-[#B11469] text-white font-chewy text-lg flex items-center justify-center shadow-md shrink-0">
                BB
              </div>
            )}
            <div className="min-w-0">
              <div className="text-[10px] font-black uppercase tracking-wider text-[#FFF025]">
                Install Build Buds App
              </div>
              <div className="font-chewy text-lg text-white leading-tight truncate">
                Always stay close to the Community
              </div>
            </div>
          </div>
        </div>

        {/* Body Copy & Actions */}
        <div className="p-4 space-y-3">
          <p
            className={`text-xs leading-relaxed ${
              isDark ? 'text-slate-200' : 'text-slate-700'
            }`}
          >
            Don&apos;t forget to install the <strong>Build Buds</strong> app on your device so you can jump straight into the <strong>Community</strong> anytime with one tap.
          </p>

          {showBrowserGuide && (
            <div
              className={`rounded-2xl p-3 text-[11px] leading-relaxed border space-y-2 ${
                isDark
                  ? 'bg-white/5 border-white/15 text-slate-200'
                  : 'bg-slate-50 border-slate-200 text-slate-700'
              }`}
            >
              <div className="flex items-center gap-1.5 font-black text-[#B11469] dark:text-[#FFF025] uppercase tracking-wider">
                {isIOS ? <Smartphone className="w-3.5 h-3.5" /> : <Monitor className="w-3.5 h-3.5" />}
                <span>{isIOS ? 'Add on iPhone / iPad' : 'Install from your browser'}</span>
              </div>
              {isIOS ? (
                <p>
                  Tap the <strong>Share</strong> button in Safari, then choose{' '}
                  <strong>Add to Home Screen</strong> to open Build Buds directly in Community mode.
                </p>
              ) : (
                <p>
                  Look for the <strong>Install</strong> icon in your address bar or open your browser menu (<strong>⋮ → Install app</strong>).
                </p>
              )}
              {onLaunchAppMode && (
                <button
                  type="button"
                  onClick={() => {
                    handleDismiss();
                    onLaunchAppMode();
                  }}
                  className="inline-flex items-center gap-1 font-extrabold text-[#B11469] hover:underline cursor-pointer"
                >
                  <span>Open Community view right now</span>
                  <ArrowRight className="w-3 h-3" />
                </button>
              )}
            </div>
          )}

          <div className="flex items-center gap-2 pt-0.5">
            <button
              type="button"
              onClick={handleInstallClick}
              disabled={isInstalling}
              className="flex-1 py-2.5 px-3.5 rounded-xl bg-[#FFF025] hover:bg-[#ffe500] disabled:opacity-70 text-black font-black text-xs border-2 border-black brand-shadow-sm flex items-center justify-center gap-2 cursor-pointer transition-transform active:scale-[0.98]"
            >
              <Download className="w-4 h-4 shrink-0" />
              <span>
                {isInstalling
                  ? 'Opening prompt...'
                  : isIOS
                  ? 'How to Install'
                  : isInstallable
                  ? 'Install App'
                  : showBrowserGuide
                  ? 'Hide Steps'
                  : 'Install App'}
              </span>
            </button>

            <button
              type="button"
              onClick={handleDismiss}
              className={`py-2.5 px-3.5 rounded-xl text-xs font-bold border-2 cursor-pointer transition-colors ${
                isDark
                  ? 'border-white/15 bg-white/5 hover:bg-white/10 text-slate-200'
                  : 'border-slate-300 bg-slate-100 hover:bg-slate-200 text-slate-800'
              }`}
            >
              Not now
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
};
