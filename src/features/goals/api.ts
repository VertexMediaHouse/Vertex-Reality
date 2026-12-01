import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { db, ok, respond, write } from '../../lib/db'
import { supabase } from '../../lib/supabase'
import { goalProgress, isWon, manualThisPeriod, periodRange, wonAt } from '../../lib/rules'
import type { Goal, GoalMetric, GoalPeriod } from '../../lib/types'

export type GoalRow = Goal & { actual: number }

/** Every target with what has actually happened in the period in progress. */
export function useGoals() {
  return useQuery({
    queryKey: ['goals'],
    queryFn: () => respond(db.goals.map((g): GoalRow => ({ ...g, actual: goalProgress(db, g) }))),
  })
}

/**
 * One target per (period, metric), so saving is an upsert. A target of zero clears it —
 * that removes the need for a separate delete and an empty-state form.
 */
export function useSaveGoal() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ period, metric, target }: { period: GoalPeriod; metric: GoalMetric; target: number }) =>
      write(async () => {
        if (!Number.isFinite(target) || target < 0) throw new Error('Enter a target of zero or more')
        if (target === 0) {
          ok(await supabase.from('goals').delete().eq('period', period).eq('metric', metric).is('user_id', null))
          return null
        }
        // (period, metric, user_id) is unique NULLS NOT DISTINCT; these are team targets (user_id null).
        // Saving bumps updated_at, which would revive last period's hand-entered tally, so zero it if it is stale.
        const existing = db.goals.find(g => g.period === period && g.metric === metric && !g.user_id)
        const stale = existing && (existing.manual ?? 0) > 0 && manualThisPeriod(existing) === 0
        return ok(await supabase.from('goals').upsert({ period, metric, target, user_id: null, ...(stale ? { manual: 0 } : {}) }, { onConflict: 'period,metric,user_id' })
          .select().single()) as Goal
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['goals'] })
    },
  })
}

/**
 * Adds to (or subtracts from) the hand-entered tally for a target, for work that happened
 * outside the CRM. Kept separate from the counted actual so the count stays truthful.
 */
export function useAddGoalManual() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ period, metric, delta }: { period: GoalPeriod; metric: GoalMetric; delta: number }) =>
      write(async () => {
        if (!Number.isFinite(delta) || delta === 0) throw new Error('Enter an amount to add')
        const existing = db.goals.find(g => g.period === period && g.metric === metric && !g.user_id)
        if (!existing) throw new Error('Set a target first')
        // ponytail: read-modify-write. Two people adding at the same moment lose one entry;
        // move it into a SQL `manual = manual + delta` function if that ever matters.
        return ok(await supabase.from('goals')
          .update({ manual: Math.max(0, manualThisPeriod(existing) + delta) })
          .eq('id', existing.id).select().single()) as Goal
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['goals'] })
    },
  })
}

/** "1 – 31 Oct 2026" for the period on screen, so a number always has a window attached. */
export function periodLabel(period: GoalPeriod, now = new Date()) {
  const { start, end } = periodRange(period, now)
  const last = new Date(end.getTime() - 86400e3)
  if (period === 'yearly') return String(start.getFullYear())
  if (period === 'monthly') return start.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
  return `${start.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })} – ${last.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`
}

export function periodDaysRemaining(period: GoalPeriod, now = new Date()) {
  const { end } = periodRange(period, now)
  const diff = end.getTime() - now.getTime()
  return Math.max(0, Math.ceil(diff / (1000 * 60 * 60 * 24)))
}

export function periodTotalDays(period: GoalPeriod, now = new Date()) {
  const { start, end } = periodRange(period, now)
  return Math.max(1, Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)))
}

export function periodElapsedPercent(period: GoalPeriod, now = new Date()) {
  const { start, end } = periodRange(period, now)
  const total = end.getTime() - start.getTime()
  const elapsed = Math.max(0, Math.min(total, now.getTime() - start.getTime()))
  return Math.min(100, Math.round((elapsed / total) * 100))
}

/** Pulls real CRM deals and tasks contributing to the goals in this period. */
export function usePeriodBreakdown(period: GoalPeriod, now = new Date()) {
  return useQuery({
    queryKey: ['period_breakdown', period],
    queryFn: () => {
      const { start, end } = periodRange(period, now)
      const within = (iso: string) => {
        const d = Date.parse(iso)
        return d >= start.getTime() && d < end.getTime()
      }

      const wonLeads = db.leads
        .filter(l => isWon(l) && within(wonAt(l)))
        .map(l => {
          const contact = db.contacts.find(c => c.id === l.contact_id)
          const property = l.property_ids[0] ? db.properties.find(p => p.id === l.property_ids[0]) : null
          const revenue = l.budget_max ?? l.budget_min ?? 0
          return {
            id: l.id,
            name: contact?.name ?? 'Client',
            phone: contact?.phone ?? '',
            propertyTitle: property?.title ?? l.property_interest ?? 'Property',
            revenue,
            updatedAt: wonAt(l),
          }
        })

      const completedVisits = db.tasks
        .filter(k => k.kind === 'site_visit' && k.status === 'done' && within(k.due_at))
        .map(t => {
          const property = t.property_id ? db.properties.find(p => p.id === t.property_id) : null
          const lead = t.lead_id ? db.leads.find(l => l.id === t.lead_id) : null
          const contact = lead ? db.contacts.find(c => c.id === lead.contact_id) : null
          return {
            id: t.id,
            title: t.title,
            dueAt: t.due_at,
            clientName: contact?.name ?? null,
            propertyTitle: property?.title ?? null,
          }
        })

      const scheduledVisits = db.tasks.filter(k => k.kind === 'site_visit' && k.status === 'pending' && within(k.due_at))
      const builderMeetings = db.tasks
        .filter(k => k.kind === 'meeting' && k.status !== 'cancelled' && within(k.due_at))
        .map(t => {
          const property = t.property_id ? db.properties.find(p => p.id === t.property_id) : null
          return { id: t.id, title: t.title, dueAt: t.due_at, status: t.status, propertyTitle: property?.title ?? null }
        })

      return respond({
        wonLeads,
        completedVisits,
        scheduledVisitsCount: scheduledVisits.length,
        builderMeetings,
        daysRemaining: periodDaysRemaining(period, now),
        totalDays: periodTotalDays(period, now),
        elapsedPercent: periodElapsedPercent(period, now),
      })
    },
  })
}
