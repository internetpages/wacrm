import { describe, expect, it } from 'vitest'
import { matchNumberedReply, renderNumberedMenu } from './menu'

const opts = [
  { id: 'a', title: 'Sales' },
  { id: 'b', title: 'Support' },
]

describe('renderNumberedMenu', () => {
  it('renders buttons as a numbered list', () => {
    const r = renderNumberedMenu({ kind: 'buttons', body: 'Hi', buttons: opts })
    expect(r.text).toBe('Hi\n\n1. Sales\n2. Support')
    expect(r.options).toEqual(opts)
  })

  it('flattens list sections in order and appends the footer', () => {
    const r = renderNumberedMenu({
      kind: 'list',
      body: 'Pick',
      buttonLabel: 'Open',
      footer: 'Thanks',
      sections: [
        { title: 'S1', rows: [{ id: 'r1', title: 'One' }] },
        { rows: [{ id: 'r2', title: 'Two' }, { id: 'r3', title: 'Three' }] },
      ],
    } as never)
    expect(r.text).toBe('Pick\n\n1. One\n2. Two\n3. Three\n\nThanks')
    expect(r.options.map((o) => o.id)).toEqual(['r1', 'r2', 'r3'])
  })
})

describe('matchNumberedReply', () => {
  it('matches by 1-based number', () => {
    expect(matchNumberedReply(' 2 ', opts)).toBe('b')
  })
  it('matches by case-insensitive title', () => {
    expect(matchNumberedReply('support', opts)).toBe('b')
  })
  it('returns null for out-of-range or unrelated text', () => {
    expect(matchNumberedReply('3', opts)).toBeNull()
    expect(matchNumberedReply('0', opts)).toBeNull()
    expect(matchNumberedReply('hello', opts)).toBeNull()
  })
})
