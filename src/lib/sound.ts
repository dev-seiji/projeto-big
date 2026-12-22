import { useSyncExternalStore } from 'react'

/** Espera máxima pelo navegador. Passou disso, o aviso perdeu a hora. */
const LATE = 1000

let audio: AudioContext | undefined
let touches = 0
const watchers = new Set<() => void>()
const playing = new Set<GainNode>()

/** Corta a nota pela metade, para o resto não soar quando o áudio voltar. */
function silence() {
  playing.forEach((volume) => volume.disconnect())
  playing.clear()
}

/** Chamado a cada toque ou tecla: o navegador só libera som depois de um. Não toca nada. */
export function unlockSound() {
  touches++
  if (!audio) {
    audio = new AudioContext()
    audio.onstatechange = () => {
      if (soundBlocked()) silence()
      watchers.forEach((changed) => changed())
    }
  }
  resumeSound()
}

/** O celular suspende o som com a tela apagada. Ao voltar, às vezes nem precisa de toque. */
export function resumeSound() {
  void audio?.resume().catch(() => {})
}

const soundBlocked = () => audio?.state !== 'running'

function watch(changed: () => void) {
  watchers.add(changed)
  return () => void watchers.delete(changed)
}

export const useSoundBlocked = () => useSyncExternalStore(watch, soundBlocked)

export async function playAlert() {
  const [touch, asked] = [touches, Date.now()]
  if (audio?.state !== 'running') await audio?.resume().catch(() => {})
  // Bloqueado, o resume só termina no toque seguinte: tocar aí pareceria resposta ao toque, como um cancelamento.
  if (audio?.state !== 'running' || touches !== touch || Date.now() - asked > LATE) return
  for (const [start, frequency] of [[0, 660], [0.22, 440]]) {
    const oscillator = audio.createOscillator()
    const volume = audio.createGain()
    oscillator.frequency.value = frequency
    volume.gain.setValueAtTime(0.3, audio.currentTime + start)
    volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + start + 0.2)
    oscillator.connect(volume).connect(audio.destination)
    oscillator.start(audio.currentTime + start)
    oscillator.stop(audio.currentTime + start + 0.2)
    playing.add(volume)
    // Vale também para o relógio do áudio parado sem o navegador avisar.
    setTimeout(() => {
      volume.disconnect()
      playing.delete(volume)
    }, LATE)
  }
}
