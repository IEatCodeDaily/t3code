import { useEffect, useRef } from "react";
import { cn } from "~/lib/utils";
import { isSafeHttpUrl, parseLottieAnimationData } from "./workingAnimation.logic";

interface LottieAnimationInstance {
  play(): void;
  pause(): void;
  destroy(): void;
}

interface LottiePlayerApi {
  loadAnimation(params: {
    container: Element;
    renderer: "svg";
    loop: boolean;
    autoplay: boolean;
    animationData?: Record<string, unknown>;
    path?: string;
  }): LottieAnimationInstance;
}

function loadLottiePlayer(): Promise<LottiePlayerApi> {
  return import("lottie-web/build/player/lottie_light").then((mod) => {
    const candidate =
      (mod as { default?: LottiePlayerApi }).default ?? (mod as unknown as LottiePlayerApi);
    return candidate;
  });
}

export function WorkingAnimationLottie({ data, className }: { data: string; className?: string }) {
  const containerRef = useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts and pauses the imperative lottie-web SVG player based on visibility and reduced motion
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const inlineData = parseLottieAnimationData(data);
    const remoteUrl = inlineData === null && isSafeHttpUrl(data.trim()) ? data.trim() : null;
    if (inlineData === null && remoteUrl === null) return;

    let cancelled = false;
    let instance: LottieAnimationInstance | null = null;
    let intersecting = true;
    const ownerWindow = container.ownerDocument.defaultView ?? window;
    const reducedMotion = ownerWindow.matchMedia("(prefers-reduced-motion: reduce)");

    const syncPlayback = () => {
      if (!instance) return;
      const shouldPlay =
        intersecting &&
        container.ownerDocument.visibilityState === "visible" &&
        !reducedMotion.matches;
      if (shouldPlay) instance.play();
      else instance.pause();
    };

    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
            const entry = entries.at(-1);
            if (!entry) return;
            intersecting = entry.isIntersecting;
            syncPlayback();
          })
        : null;
    observer?.observe(container);
    reducedMotion.addEventListener("change", syncPlayback);
    container.ownerDocument.addEventListener("visibilitychange", syncPlayback);

    void loadLottiePlayer()
      .then((lottie) => {
        if (cancelled) return;
        const shouldAutoplay =
          intersecting &&
          container.ownerDocument.visibilityState === "visible" &&
          !reducedMotion.matches;
        instance = lottie.loadAnimation({
          container,
          renderer: "svg",
          loop: true,
          autoplay: shouldAutoplay,
          ...(inlineData !== null
            ? { animationData: structuredClone(inlineData) }
            : { path: remoteUrl! }),
        });
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      observer?.disconnect();
      reducedMotion.removeEventListener("change", syncPlayback);
      container.ownerDocument.removeEventListener("visibilitychange", syncPlayback);
      instance?.destroy();
    };
  }, [data]);

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className={cn("shrink-0 overflow-hidden [&>svg]:size-full", className)}
    />
  );
}
