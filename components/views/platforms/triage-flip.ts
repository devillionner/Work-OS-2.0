'use client';

import { Flip } from '@/components/motion/flip';
import { prefersReducedMotion } from '@/components/motion/gsap';

/**
 * Рядки розбору «Нових чатів»: стан знімається перед тим, як рядок прибирається зі списку,
 * а після рендеру решта рядків під'їжджає на нові місця (Flip, лише transform). Рядки можуть
 * переходити між партіями, тому стан один на весь розділ.
 */
let pending: ReturnType<typeof Flip.getState> | null = null;

const rows = (root: Element | Document) => root.querySelectorAll<HTMLElement>('[data-triage-row]');

export function captureTriage(from: Element | null) {
  if (!from || prefersReducedMotion()) return;
  const root = from.closest('section') ?? document;
  const nodes = rows(root);
  if (nodes.length) pending = Flip.getState(nodes);
}

export function playTriage(root: Element | null) {
  const state = pending;
  pending = null;
  if (!state || !root) return;
  const nodes = rows(root);
  if (nodes.length) Flip.from(state, { targets: nodes, duration: 0.24, ease: 'expo.out' });
}
