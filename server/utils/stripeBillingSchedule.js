function getUpcomingPlanChange({ schedule, subscriptionId, currentPlan, prices }) {
  if (!schedule || schedule.status !== 'active' || schedule.subscription !== subscriptionId ||
      !schedule.current_phase || !Array.isArray(schedule.phases) || !prices) return null

  const currentEnd = schedule.current_phase.end_date
  if (!Number.isSafeInteger(currentEnd) || currentEnd <= 0) return null
  const next = schedule.phases.find((phase) => phase.start_date === currentEnd)
  if (!next || !Array.isArray(next.items) || next.items.length !== 1) return null

  const item = next.items[0]
  const priceId = typeof item.price === 'string' ? item.price : item.price?.id
  const nextPlan = Object.entries(prices).find(([, id]) => id === priceId)?.[0]
  if (!['base', 'ai'].includes(nextPlan) || nextPlan === currentPlan ||
      (item.quantity != null && item.quantity !== 1)) return null

  return { plan: nextPlan, effectiveAt: new Date(currentEnd * 1000).toISOString() }
}

module.exports = { getUpcomingPlanChange }
