const MAX_SIDE = 800
const TARGET_BYTES = 120_000
/** Limite do bucket `request-photos`. */
const MAX_BYTES = 307_200
const UNREADABLE = 'Não deu para ler essa foto. Tente tirar outra.'

/** Reduz a foto para no máximo 800 px e cerca de 120 KB, sempre em JPEG (o Safari não gera WebP). */
export async function compressPhoto(file: Blob): Promise<Blob> {
  const image = await createImageBitmap(file).catch(() => {
    throw new Error(UNREADABLE)
  })
  const scale = Math.min(1, MAX_SIDE / Math.max(image.width, image.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(image.width * scale)
  canvas.height = Math.round(image.height * scale)
  const context = canvas.getContext('2d')
  if (!context) throw new Error(UNREADABLE)
  // JPEG não tem transparência: sem o fundo branco, PNG transparente vira preto.
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  image.close()

  let blob: Blob | null = null
  for (const quality of [0.75, 0.6, 0.45, 0.3]) {
    blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality))
    if (blob && blob.size <= TARGET_BYTES) break
  }
  if (!blob) throw new Error(UNREADABLE)
  if (blob.size > MAX_BYTES) throw new Error('A foto ficou grande demais. Tire outra mais de perto.')
  return blob
}
