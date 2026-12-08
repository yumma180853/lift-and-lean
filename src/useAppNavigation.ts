import { useEffect, useRef, useState } from 'react';
import type { Tab } from './types';

type View = { tab: Tab; date: string | null; fromWorkoutHistory?: boolean };
const home: View = { tab: 'dashboard', date: null };
const workoutHistory: View = { tab: 'workout', date: null };

function readView(state: any): View {
  const view = state?.liftLeanView;
  if (!view || !['dashboard', 'workout', 'analysis', 'settings'].includes(view.tab)) return home;
  if (view.tab === 'workout' && typeof view.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(view.date)) {
    return { tab: 'workout', date: view.date, fromWorkoutHistory: view.fromWorkoutHistory === true };
  }
  return { tab: view.tab, date: null };
}

export function useAppNavigation(personal: boolean) {
  const [view, setView] = useState<View>(() => personal ? readView(window.history.state) : home);
  const returning = useRef(false);

  useEffect(() => {
    if (!personal) return;
    const restore = (event: PopStateEvent) => {
      returning.current = false;
      setView(readView(event.state));
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [personal]);

  function show(next: View, replace = false) {
    if (returning.current || (view.tab === next.tab && view.date === next.date)) return;
    if (personal) {
      const state = { ...window.history.state, liftLeanView: next };
      if (replace) window.history.replaceState(state, '');
      else window.history.pushState(state, '');
      window.scrollTo(0, 0);
    }
    setView(next);
  }

  function closeWorkoutDay() {
    if (personal && view.fromWorkoutHistory) {
      // This detail was pushed from the list. Reuse that entry for native Back/Forward.
      if (!returning.current) {
        returning.current = true;
        window.history.back();
      }
      return;
    }
    // A day opened directly from Home has no list underneath it.
    show(workoutHistory, true);
  }

  function navigate(tab: Tab) {
    if (personal && tab === 'workout' && view.tab === 'workout' && view.date) closeWorkoutDay();
    else if (tab !== view.tab) show({ tab, date: null });
  }

  function openWorkoutDay(date: string) {
    show({ tab: 'workout', date, fromWorkoutHistory: view.tab === 'workout' && view.date === null });
  }

  return { tab: view.tab, selectedDate: view.date, navigate, openWorkoutDay, closeWorkoutDay };
}
