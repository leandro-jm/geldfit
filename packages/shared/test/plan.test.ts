import { describe, expect, it } from 'vitest';
import {
  habitPeriodStart,
  habitProgress,
  monthSpan,
  PLAN_TEMPLATE,
  planCostEnd,
  planSplitLabel,
} from '../src/index.js';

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

describe('Plano do Ano: custo dividido por mês', () => {
  it('conta os meses com início e fim, inclusive virando o ano', () => {
    expect(monthSpan('2027-01-15', '2027-06-01')).toBe(6);
    expect(monthSpan('2026-11-01', '2027-02-01')).toBe(4);
    expect(monthSpan('2027-03-01', '2027-03-31')).toBe(1);
  });
  it('fim do custo e rótulo', () => {
    expect(planCostEnd({ costDate: '2027-01-01', costMonths: 6, endDate: '2027-12-31' })).toBe('2027-06-01');
    expect(planCostEnd({ costDate: null, costMonths: null, endDate: '2027-12-31' })).toBe('2027-12-31');
    expect(planSplitLabel(600_000, '2027-01-01', 6)).toMatch(
      /^6x de R\$\s1\.000,00, de jan\/2027 a jun\/2027$/,
    );
    expect(planSplitLabel(10_000, '2027-01-01', 3)).toContain('3x de cerca de');
  });
});
