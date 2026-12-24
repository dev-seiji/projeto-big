// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

/** Áudio de mentira. `allowed` diz se o navegador deixa tocar. */
class FakeAudio {
  static all: FakeAudio[] = []
  static allowed = true
  static broken = false
  static stuck = false
  state = 'suspended'
  currentTime = 0
  destination = {}
  onstatechange: (() => void) | null = null
  waiting: (() => void)[] = []
  tones: { connected: boolean; heard: boolean }[] = []
  constructor() {
    if (FakeAudio.broken) throw new Error('sem áudio')
    FakeAudio.all.push(this)
  }
  resume() {
    return new Promise<void>((ok) => {
      this.waiting.push(ok)
      // O navegador de verdade nunca libera na mesma hora.
      if (FakeAudio.allowed) queueMicrotask(() => this.release())
    })
  }
  release() {
    this.state = 'running'
    this.onstatechange?.()
    this.waiting.splice(0).forEach((ok) => ok())
  }
  /** iPhone depois da tela apagada: diz que está tocando, mas sai mudo até reiniciar. */
  mute = false
  async suspend() {
    if (FakeAudio.stuck) return new Promise<void>(() => {})
    // Como no navegador, a troca de estado não é imediata.
    await Promise.resolve()
    this.state = 'suspended'
    this.mute = false
    this.onstatechange?.()
  }
  async close() {
    this.state = 'closed'
    this.onstatechange?.()
  }
  block() {
    FakeAudio.allowed = false
    this.state = 'interrupted'
    this.onstatechange?.()
  }
  createOscillator() {
    return { frequency: {}, connect: (node: unknown) => node, start() {}, stop() {} }
  }
  createGain() {
    const tone = { connected: false, heard: !this.mute }
    this.tones.push(tone)
    return {
      gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect: () => void (tone.connected = true),
      disconnect: () => void (tone.connected = false),
    }
  }
}

let sound: typeof import('./sound')
beforeEach(async () => {
  vi.useFakeTimers()
  Object.assign(FakeAudio, { all: [], allowed: true, broken: false, stuck: false })
  vi.stubGlobal('AudioContext', FakeAudio)
  vi.stubGlobal('navigator', { userAgent: 'iPhone' })
  vi.resetModules()
  sound = await import('./sound')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
const settle = () => vi.advanceTimersByTimeAsync(0)
const tones = () => FakeAudio.all.flatMap((a) => a.tones).length
const heard = () => FakeAudio.all.flatMap((a) => a.tones).filter((t) => t.heard).length

test('liberar o som é silencioso, e depois o aviso toca', async () => {
  sound.unlockSound()
  await settle()
  expect(tones()).toBe(0)
  await sound.playAlert()
  expect(tones()).toBe(2)
})

test('avisos bloqueados são descartados: o toque seguinte não os solta, e o próximo aviso toca uma vez', async () => {
  sound.unlockSound()
  await settle()
  FakeAudio.all[0].block()
  void sound.playAlert()
  void sound.playAlert()
  void sound.playAlert()
  await settle()

  FakeAudio.allowed = true
  sound.unlockSound()
  await settle()
  expect(tones()).toBe(0)
  await sound.playAlert()
  expect(tones()).toBe(2)
})

test('com o som liberado, tocar na tela na mesma hora não descarta o aviso', async () => {
  sound.unlockSound()
  await settle()
  void sound.playAlert()
  sound.unlockSound()
  await settle()
  expect(tones()).toBe(2)
})

test('aviso preso com a tela apagada não toca quando o áudio volta sozinho', async () => {
  sound.unlockSound()
  await settle()
  FakeAudio.all[0].block()
  void sound.playAlert()
  await vi.advanceTimersByTimeAsync(60_000)
  FakeAudio.all[0].release()
  await settle()
  expect(tones()).toBe(0)
})

test('tela apagada deixou o áudio mudo dizendo que toca: ao voltar, o próximo aviso sai', async () => {
  sound.unlockSound()
  await settle()
  FakeAudio.all[0].mute = true
  sound.wakeSound()
  await settle()
  await sound.playAlert()
  expect(heard()).toBe(2)
})

test('se o iPhone não religa sozinho, o primeiro toque troca o áudio, uma vez só', async () => {
  sound.unlockSound()
  await settle()
  FakeAudio.all[0].block()
  sound.wakeSound()
  await settle()
  FakeAudio.allowed = true
  sound.unlockSound()
  sound.unlockSound()
  await vi.advanceTimersByTimeAsync(1000)
  expect(FakeAudio.all.map((a) => a.state)).toEqual(['closed', 'running'])
  expect(tones()).toBe(0)
  await sound.playAlert()
  expect(heard()).toBe(2)
})

test('aviso que chega enquanto o iPhone religa o áudio espera e não é cortado', async () => {
  sound.unlockSound()
  await settle()
  void sound.wakeSound()
  void sound.playAlert()
  await settle()
  expect(FakeAudio.all[0].tones.map((t) => t.connected)).toEqual([true, true])
})

test('áudio que se diz ligado também é trocado no primeiro toque depois da volta', async () => {
  sound.unlockSound()
  await settle()
  sound.wakeSound()
  await settle()
  FakeAudio.all[0].mute = true
  sound.unlockSound()
  await settle()
  await sound.playAlert()
  expect(heard()).toBe(2)
})

test('o toque que troca o áudio não corta o aviso que está tocando', async () => {
  sound.unlockSound()
  await settle()
  sound.wakeSound()
  await settle()
  await sound.playAlert()
  sound.unlockSound()
  await settle()
  expect(FakeAudio.all[0].state).toBe('running')
  expect(FakeAudio.all[0].tones.map((t) => t.connected)).toEqual([true, true])
})

test('duas voltas seguidas, com e sem toque no meio: o aviso espera e não é cortado', async () => {
  for (const touch of [false, true]) {
    sound.unlockSound()
    await settle()
    sound.wakeSound()
    if (touch) sound.unlockSound()
    await Promise.resolve()
    sound.wakeSound()
    void sound.playAlert()
    await settle()
    expect(FakeAudio.all.at(-1)!.tones.map((t) => t.connected)).toEqual([true, true])
    await vi.advanceTimersByTimeAsync(1000)
  }
})

test('pausa que nunca termina não prende os avisos seguintes', async () => {
  sound.unlockSound()
  await settle()
  FakeAudio.stuck = true
  sound.wakeSound()
  await vi.advanceTimersByTimeAsync(1000)
  void sound.playAlert()
  await settle()
  expect(tones()).toBe(2)
})

test('se o áudio novo falhar, o toque seguinte tenta de novo', async () => {
  sound.unlockSound()
  await settle()
  sound.wakeSound()
  await settle()
  FakeAudio.broken = true
  expect(sound.unlockSound).toThrow()
  FakeAudio.broken = false
  sound.unlockSound()
  await settle()
  expect(FakeAudio.all.length).toBe(2)
})

test('no PC, voltar para a aba não corta o aviso nem troca o áudio', async () => {
  vi.stubGlobal('navigator', { userAgent: 'Windows' })
  sound.unlockSound()
  await settle()
  await sound.playAlert()
  void sound.wakeSound()
  await settle()
  expect(FakeAudio.all[0].tones.map((t) => t.connected)).toEqual([true, true])
  await vi.advanceTimersByTimeAsync(1000)
  sound.unlockSound()
  expect(FakeAudio.all.length).toBe(1)
})

test('aviso sem nenhum toque antes não toca nem fica guardado', async () => {
  await sound.playAlert()
  sound.unlockSound()
  await settle()
  expect(tones()).toBe(0)
})

test('tela apagada no meio do aviso: o resto da nota não soa na volta', async () => {
  sound.unlockSound()
  await settle()
  await sound.playAlert()
  await vi.advanceTimersByTimeAsync(50)
  FakeAudio.all[0].block()
  FakeAudio.all[0].release()
  expect(FakeAudio.all[0].tones.map((t) => t.connected)).toEqual([false, false])
})

test('Ativar alertas pelo teclado, com o som ainda suspenso, toca o som de teste', async () => {
  // Tab não conta como gesto para o navegador: o som segue suspenso.
  FakeAudio.allowed = false
  sound.unlockSound()
  await settle()
  // Enter chega como keydown, click e o próprio botão.
  FakeAudio.allowed = true
  sound.unlockSound()
  sound.unlockSound()
  sound.unlockSound()
  void sound.playAlert()
  await settle()
  expect(tones()).toBe(2)
})

test('a tela acompanha o bloqueio: some ao liberar e volta se o áudio parar', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const box = document.createElement('div')
  const root = createRoot(box)
  act(() => root.render(createElement(() => (sound.useSoundBlocked() ? 'bloqueado' : 'liberado'))))
  expect(box.textContent).toBe('bloqueado')
  await act(async () => {
    sound.unlockSound()
    await settle()
  })
  expect(box.textContent).toBe('liberado')
  act(() => FakeAudio.all[0].block())
  expect(box.textContent).toBe('bloqueado')
  act(() => root.unmount())
})

test('nota que não saiu na hora é desligada, para não soar quando o relógio do áudio voltar a andar', async () => {
  sound.unlockSound()
  await settle()
  await sound.playAlert()
  expect(FakeAudio.all[0].tones.map((t) => t.connected)).toEqual([true, true])
  await vi.advanceTimersByTimeAsync(1000)
  expect(FakeAudio.all[0].tones.map((t) => t.connected)).toEqual([false, false])
})
