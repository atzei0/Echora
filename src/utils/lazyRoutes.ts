import React from 'react';

function createLazyModule<T extends React.ComponentType<any>>(
  factory: () => Promise<{ default: T }>
) {
  let cachedPromise: Promise<{ default: T }> | null = null;

  const load = (): Promise<{ default: T }> => {
    if (!cachedPromise) {
      cachedPromise = factory().catch((err) => {
        cachedPromise = null;
        throw err;
      });
    }
    return cachedPromise;
  };

  const Component = React.lazy(load);
  return { Component, load };
}

const vocalExercisePlayerRoute = createLazyModule(() =>
  import('../components/VocalExercisePlayer').then((m) => ({ default: m.VocalExercisePlayer }))
);
const vocalWorkoutRoute = createLazyModule(() =>
  import('../components/VocalWorkoutView').then((m) => ({ default: m.VocalWorkoutView }))
);
const vocalCooldownRoute = createLazyModule(() =>
  import('../components/VocalCooldownView').then((m) => ({ default: m.VocalCooldownView }))
);
const toolsRoute = createLazyModule(() =>
  import('../components/ToolsView').then((m) => ({ default: m.ToolsView }))
);
const aboutRoute = createLazyModule(() =>
  import('../components/AboutView').then((m) => ({ default: m.AboutView }))
);
const pricingRoute = createLazyModule(() =>
  import('../components/SubscriptionsView').then((m) => ({ default: m.SubscriptionsView }))
);
const profileRoute = createLazyModule(() =>
  import('../components/UserProfileView').then((m) => ({ default: m.UserProfileView }))
);
const tunerRoute = createLazyModule(() =>
  import('../components/PitchDetectorView').then((m) => ({ default: m.PitchDetectorView }))
);
const rangeTestRoute = createLazyModule(() =>
  import('../components/VocalRangeTester').then((m) => ({ default: m.VocalRangeTester }))
);
const journalRoute = createLazyModule(() =>
  import('../components/PracticeHistory').then((m) => ({ default: m.PracticeHistory }))
);
const authModalRoute = createLazyModule(() =>
  import('../components/AuthModal').then((m) => ({ default: m.AuthModal }))
);
const subscriptionModalRoute = createLazyModule(() =>
  import('../components/SubscriptionModal').then((m) => ({ default: m.SubscriptionModal }))
);

export const LazyVocalExercisePlayer = vocalExercisePlayerRoute.Component;
export const LazyVocalWorkoutView = vocalWorkoutRoute.Component;
export const LazyVocalCooldownView = vocalCooldownRoute.Component;
export const LazyToolsView = toolsRoute.Component;
export const LazyAboutView = aboutRoute.Component;
export const LazySubscriptionsView = pricingRoute.Component;
export const LazyUserProfileView = profileRoute.Component;
export const LazyPitchDetectorView = tunerRoute.Component;
export const LazyVocalRangeTester = rangeTestRoute.Component;
export const LazyPracticeHistory = journalRoute.Component;
export const LazyAuthModal = authModalRoute.Component;
export const LazySubscriptionModal = subscriptionModalRoute.Component;

const TAB_LOADERS: Record<string, () => Promise<unknown>> = {
  exercises: vocalExercisePlayerRoute.load,
  workout: async () => {
    await Promise.all([vocalWorkoutRoute.load(), vocalExercisePlayerRoute.load()]);
  },
  cooldown: async () => {
    await Promise.all([vocalCooldownRoute.load(), vocalExercisePlayerRoute.load()]);
  },
  tools: toolsRoute.load,
  about: aboutRoute.load,
  pricing: pricingRoute.load,
  profile: profileRoute.load,
  tuner: tunerRoute.load,
  range_test: rangeTestRoute.load,
  journal: journalRoute.load,
};

export function prefetchTab(tab: string): void {
  const loader = TAB_LOADERS[tab];
  if (!loader) return;
  void loader().catch(() => {
    // Ignore background prefetch errors; React.lazy handles retry on navigation.
  });
}

export function prefetchAuthModal(): void {
  void authModalRoute.load().catch(() => {});
}

export function prefetchSubscriptionModal(): void {
  void subscriptionModalRoute.load().catch(() => {});
}
