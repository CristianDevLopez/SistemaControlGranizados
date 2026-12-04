import { addDays, businessDay, periodStart } from './business-date.ts';
import type { Goal, GoalTerms } from './types.ts';

export function goalDates(goal: Pick<GoalTerms, 'startsAt' | 'endsAt'>) {
  const from = businessDay(goal.startsAt);
  const exclusiveEnd = businessDay(goal.endsAt);
  return { from, to: exclusiveEnd > from ? addDays(exclusiveEnd, -1) : from };
}

export interface GoalOccurrence {
  id: string;
  period: GoalTerms['period'];
  from: string;
  to: string;
  cups: number;
  amount: number;
}

export function goalTerms(goal: GoalTerms): GoalTerms {
  const { period, startsAt, endsAt, cups, amount, repeatWeekly, repeatFrom } = goal;
  return { period, startsAt, endsAt, cups, amount, repeatWeekly, repeatFrom };
}

export function goalOccurrences(goals: Goal[], from: string, to: string): GoalOccurrence[] {
  return goals.flatMap((goal) => {
    if (goal.archive) return [];
    const occurrences: GoalOccurrence[] = [];
    const add = (terms: GoalTerms, start: string, end: string, id: string) => {
      if (start <= to && end >= from)
        occurrences.push({
          id,
          period: terms.period,
          from: start,
          to: end,
          cups: terms.cups,
          amount: terms.amount,
        });
    };
    const repeat = (terms: GoalTerms, before?: string) => {
      const start = terms.repeatFrom ?? goalDates(terms).from;
      const firstWeek = periodStart(from, 'week');
      for (
        let monday = start > firstWeek ? start : firstWeek;
        monday <= to && (!before || monday < before);
        monday = addDays(monday, 7)
      ) {
        add(terms, monday, addDays(monday, 6), `${goal.id}:${monday}`);
      }
    };
    for (const edit of goal.history ?? []) {
      if (edit.before.repeatWeekly) repeat(edit.before, edit.weekFrom);
    }
    if (goal.repeatWeekly) repeat(goal);
    else {
      const { from: start, to: end } = goalDates(goal);
      add(goal, start, end, goal.id);
    }
    return occurrences;
  });
}
