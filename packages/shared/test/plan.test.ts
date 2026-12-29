import { describe, expect, it } from 'vitest';
import { habitPeriodStart, habitProgress, PLAN_TEMPLATE } from '../src/index.js';

describe('Plano do Ano: hábitos', () => {
  it('semana começa na segunda', () => {
    expect(habitPeriodStart('2027-03-07', 'week')).toBe('2027-03-01'); // domingo
    expect(habitPeriodStart('2027-03-08', 'week')).toBe('2027-03-08'); // segunda
    expect(habitPeriodStart('2027-03-08', 'month')).toBe('2027-03-01');
  });
  it('conta dias distintos e só cobra período vivido por inteiro', () => {
    const dates = ['2027-03-01', '2027-03-03', '2027-03-03', '2027-03-08', '2027-03-20'];
    expect(habitProgress(dates, 3, 'week', '2027-02-01', '2027-03-10')).toMatchObject({
      current: 1,
      previous: 2,
    });
    expect(habitProgress(dates, 3, 'week', '2027-03-03', '2027-03-10').previous).toBeNull();
  });
  it('modelo tem seis áreas com nomes e cores únicos', () => {
    expect(new Set(PLAN_TEMPLATE.map((a) => a.name)).size).toBe(6);
    expect(new Set(PLAN_TEMPLATE.map((a) => a.color)).size).toBe(6);
  });
});
