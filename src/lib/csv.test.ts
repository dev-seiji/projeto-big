import { expect, test } from 'vitest'
import { toCsv } from './csv'
import type { ReplenishmentRequest } from './types'

// Datas montadas no fuso local, para o teste valer em qualquer máquina.
const request = (fields: Partial<ReplenishmentRequest> = {}): ReplenishmentRequest => ({
  id: 'a',
  item_description: 'Luva M',
  item_code: null,
  photo_url: null,
  location_note: null,
  current_qty: null,
  requested_qty: 5,
  needs_label_and_price: false,
  priority: 'normal',
  notes: null,
  stock_notes: null,
  status: 'pendente',
  requested_by: 'balcao-1',
  assigned_to: null,
  created_at: new Date(2026, 0, 5, 9, 7).toISOString(),
  updated_at: new Date(2026, 0, 5, 9, 7).toISOString(),
  completed_at: null,
  canceled_by: null,
  cancel_reason: null,
  canceler: null,
  requester: { name: 'Balcão 1' },
  assignee: null,
  ...fields,
})

const HEADER =
  '\uFEFFPedido em;Aparelho;Item;Código;Quantidade;Ainda na loja;Etiqueta e preço;Urgente;Situação;Local;Observação;Observação do estoque;Atendido por;Finalizado em;Cancelado por;Motivo do cancelamento\r\n'

test('sem pedidos sai só o cabeçalho', () => {
  expect(toCsv([])).toBe(HEADER)
})

test('cada campo vai para a sua coluna', () => {
  const full = request({
    item_code: 'EX-204',
    current_qty: 0,
    needs_label_and_price: true,
    priority: 'urgente',
    status: 'entregue',
    location_note: 'Corredor 2',
    notes: 'Cliente espera',
    stock_notes: 'Última caixa',
    assignee: { name: 'Depósito 1' },
    completed_at: new Date(2026, 0, 5, 23, 59).toISOString(),
  })
  expect(toCsv([full, request()])).toBe(
    HEADER +
      '05/01/2026 09:07;Balcão 1;Luva M;"=""EX-204""";5;0;Sim;Sim;Entregue;Corredor 2;Cliente espera;Última caixa;Depósito 1;05/01/2026 23:59;;\r\n' +
      '05/01/2026 09:07;Balcão 1;Luva M;;5;;Não;Não;Aguardando;;;;;;;\r\n',
  )
  const canceled = request({
    status: 'cancelada', canceler: { name: 'Gerência' }, cancel_reason: '=1+1', completed_at: new Date(2026, 0, 6, 8).toISOString(),
  })
  expect(toCsv([canceled])).toContain("Cancelado;;;;;06/01/2026 08:00;Gerência;'=1+1\r\n")
})

test.each([
  ['a;b', '"a;b"'],
  ['cano 1/2"', '"cano 1/2"""'],
  ['a\nb', '"a\nb"'],
  ['a, b', 'a, b'],
  ['=1+1', "'=1+1"],
  ['+55', "'+55"],
  ['-5', "'-5"],
  ['@a', "'@a"],
  ['\ta', "'\ta"],
  ['\ra', '"\'\ra"'],
  ['=A1;"x"', '"\'=A1;""x"""'],
  [' =1+1', "' =1+1"],
  ['\n=1+1', '"\'\n=1+1"'],
  [' a', ' a'],
  ['a=b', 'a=b'],
])('texto digitado %j vira %j', (text, cell) => {
  expect(toCsv([request({ item_description: text })])).toContain(`;Balcão 1;${cell};;5;`)
})

test('toda coluna de texto digitado é protegida, e número não', () => {
  const csv = toCsv([
    request({
      requester: { name: '=a' }, item_description: '=b', item_code: '=c', location_note: '=d',
      notes: '=e', stock_notes: '=f', assignee: { name: '=g' }, current_qty: -1,
    }),
  ])
  expect(csv).toContain(";'=a;'=b;'=c;5;-1;Não;Não;Aguardando;'=d;'=e;'=f;'=g;")
})

test.each([
  ['00123', '"=""00123"""'],
  ['7891234567890', '"=""7891234567890"""'],
  ['3-4', '"=""3-4"""'],
  ['1E5', '"=""1E5"""'],
  ['a";b', '"=""a"""";b"""'],
  ['=1+1', "'=1+1"],
  ['-204A', '"=""-204A"""'],
  ['+55', '"=""+55"""'],
  ['-1+A1', "'-1+A1"],
  ["-2|'x'!A0", "'-2|'x'!A0"],
])('código %j chega inteiro ao Excel, sem virar número nem data', (code, cell) => {
  expect(toCsv([request({ item_code: code })])).toContain(`;Luva M;${cell};5;`)
})

test('só número ou data em outro campo de texto também é protegido; texto comum não muda', () => {
  expect(toCsv([request({ item_description: '1E5' })])).toContain(';"=""1E5""";;5;')
  expect(toCsv([request({ item_description: 'Tubo 1E5' })])).toContain(';Tubo 1E5;;5;')
  const csv = toCsv([request({ item_description: '00123', notes: '3/4', location_note: 'Corredor 3-4' })])
  expect(csv).toContain(';"=""00123""";;5;')
  expect(csv).toContain(';Corredor 3-4;"=""3/4""";')
})
