/** "Balcão 1" e "balcao-1" viram o mesmo usuário: "balcao-1". */
export function toUsername(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** O Supabase Auth exige e-mail; `.internal` é reservado e nunca recebe mensagem. */
export function toEmail(username: string): string {
  return `${toUsername(username)}@aparelho.internal`
}
