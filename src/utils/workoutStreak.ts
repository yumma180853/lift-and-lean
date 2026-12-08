import { format, parseISO, subDays } from 'date-fns';
import type { StreakData, Workout } from '../types';

const previousDay = (date: string) => format(subDays(parseISO(date), 1), 'yyyy-MM-dd');

export function workoutStreak(workouts: Workout[], today: string): StreakData {
  const recorded = workouts.filter(workout =>
    workout.date <= today && workout.exercises.some(exercise => exercise.sets.length > 0)
  );
  const dates = [...new Set(recorded.map(workout => workout.date))].sort();
  let previous = '';
  let run = 0;
  let longest = 0;
  for (const date of dates) {
    run = previous === previousDay(date) ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = date;
  }
  const current = previous === today || previous === previousDay(today) ? run : 0;
  return {
    currentStreak: current,
    lastRecordedDate: previous,
    freezeUsedDates: [],
    longestStreak: longest,
    status: previous === today ? 'active' : current ? 'ongoing' : 'new',
  };
}
