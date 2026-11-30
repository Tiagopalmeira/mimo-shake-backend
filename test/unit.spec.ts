import { allocateProportionally, costMilliCents, milliToCents, qtyLabel, roundHalfUpDiv, weightTotalCents } from '../src/common/money';
import { createPinVerifier, verifyPin } from '../src/common/pin';
import { addMonthsClamped, businessDate, startOfBusinessDay } from '../src/common/time';
import { splitInstallments } from '../src/payables/payables.module';
import { permissionsOf } from '../src/common/permissions';

describe('regras puras', () => {
  it('arredondamento meio para cima', () => {
    expect(weightTotalCents(750, 2990)).toBe(2243);
    expect(roundHalfUpDiv(5, 10)).toBe(1);
    expect(roundHalfUpDiv(4, 10)).toBe(0);
    expect(roundHalfUpDiv(-5, 10)).toBe(-1);
  });

  it('custo: UN por unidade, G por kg, ML por L', () => {
    expect(milliToCents(costMilliCents(2, 'UN', 40))).toBe(80);
    expect(milliToCents(costMilliCents(500, 'G', 2200))).toBe(1100);
    expect(milliToCents(costMilliCents(120, 'ML', 550))).toBe(66);
  });

  it('rateio proporcional com resíduo no último', () => {
    expect(allocateProportionally(100, [1, 1, 1])).toEqual([33, 33, 34]);
    expect(allocateProportionally(0, [5, 5])).toEqual([0, 0]);
  });

  it('parcelas: resíduo na última e meses com fim de mês', () => {
    expect(splitInstallments(10000, 3)).toEqual([3333, 3333, 3334]);
    expect(addMonthsClamped('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonthsClamped('2026-12-15', 1)).toBe('2027-01-15');
  });

  it('dia de negócio em America/Sao_Paulo', () => {
    expect(businessDate(new Date('2026-11-30T02:30:00Z'))).toBe('2026-11-29');
    expect(startOfBusinessDay('2026-11-30').toISOString()).toBe('2026-11-30T03:00:00.000Z');
  });

  it('rótulos de quantidade', () => {
    expect(qtyLabel(1250, 'G')).toBe('1,25 kg');
    expect(qtyLabel(3, 'UN')).toBe('3 un');
    expect(qtyLabel(1500, 'ML')).toBe('1,5 L');
  });

  it('verificador PBKDF2 do PIN', () => {
    const v = createPinVerifier('1234');
    expect(v.iterations).toBe(100000);
    expect(verifyPin('1234', v)).toBe(true);
    expect(verifyPin('4321', v)).toBe(false);
  });

  it('tabela de permissões', () => {
    expect(permissionsOf('MANAGER')).not.toContain('settings.manage');
    expect(permissionsOf('ADMIN')).toHaveLength(16);
    expect(permissionsOf('STOCK')).toEqual(['stock.view', 'stock.manage']);
  });
});

describe('corsMatchers', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { corsMatchers } = require('../src/app.factory');
  const test = (list: string[], origin: string) =>
    corsMatchers(list).some((m: string | RegExp) => (typeof m === 'string' ? m === origin : m.test(origin)));

  it('aceita origem exata e remove barra final da configuração', () => {
    expect(test(['https://mimo.vercel.app/'], 'https://mimo.vercel.app')).toBe(true);
    expect(test(['https://mimo.vercel.app'], 'https://outro.vercel.app')).toBe(false);
  });

  it('coringa casa só um trecho do host, sem ponto', () => {
    const list = ['https://mimo-shake-frontend-*-tiagopalmeiras-projects.vercel.app'];
    expect(test(list, 'https://mimo-shake-frontend-3cb6rkgqj-tiagopalmeiras-projects.vercel.app')).toBe(true);
    expect(test(list, 'https://mimo-shake-frontend-x.evil.com-tiagopalmeiras-projects.vercel.app')).toBe(false);
    expect(test(list, 'https://evil.com/mimo-shake-frontend-a-tiagopalmeiras-projects.vercel.app')).toBe(false);
  });
});
