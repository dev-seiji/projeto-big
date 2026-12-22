let audio: AudioContext | undefined

/** O navegador só libera som depois de um toque na página. */
export function unlockSound() {
  audio ??= new AudioContext()
  void audio.resume()
}

export async function playAlert() {
  // O celular suspende o som quando a tela apaga.
  await audio?.resume().catch(() => {})
  if (audio?.state !== 'running') return
  for (const [start, frequency] of [[0, 660], [0.22, 440]]) {
    const oscillator = audio.createOscillator()
    const volume = audio.createGain()
    oscillator.frequency.value = frequency
    volume.gain.setValueAtTime(0.3, audio.currentTime + start)
    volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + start + 0.2)
    oscillator.connect(volume).connect(audio.destination)
    oscillator.start(audio.currentTime + start)
    oscillator.stop(audio.currentTime + start + 0.2)
  }
}
