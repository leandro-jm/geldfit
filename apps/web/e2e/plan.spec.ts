import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { apiSignUp, expectNoHorizontalScroll, seedWorkspace } from './helpers';

const SHOTS = fileURLToPath(new URL('./__screenshots__/', import.meta.url));

test('Plano do Ano: modelo, iniciativa com custo, progresso, visão do ano e celular', async ({ page }) => {
  const { workspaceId } = await apiSignUp(page.request, 'Lia Plano');
  await seedWorkspace(page.request, workspaceId);
  const year = new Date().getFullYear() + 1;
  await page.goto('/plano');
  await expect(page.getByRole('heading', { name: 'Plano do Ano', level: 1 })).toBeVisible();
  while (!(await page.getByText(String(year), { exact: true }).isVisible()))
    await page.getByRole('button', { name: 'Próximo ano' }).click();
  await page.getByRole('button', { name: 'Usar o modelo com seis áreas' }).click();
  await expect(page.getByTestId('plan-item')).toHaveCount(20);

  await page.getByRole('button', { name: 'Nova iniciativa em Viagem' }).click();
  await page.getByLabel('Nome', { exact: true }).fill('Praia em família');
  await page.getByLabel('Prazo ou data').fill(`${year}-09-10`);
  await page.getByLabel('Custo previsto (R$)').fill('6.000');
  await page.getByRole('button', { name: 'Salvar' }).click();
  const card = page.getByTestId('plan-item').filter({ hasText: 'Praia em família' });
  await expect(card).toContainText('6.000,00');

  await page.getByRole('button', { name: 'Ações de Academia' }).click();
  await page.getByRole('menuitem', { name: 'Registrar progresso' }).click();
  await page.getByRole('button', { name: 'Registrar', exact: true }).click();
  await expect(page.getByTestId('plan-item').filter({ hasText: 'Academia' })).toContainText('1 de 3');
  await expect(page.locator('[role=dialog]')).toHaveCount(0);

  const axe = async (where: string) => {
    const r = await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa']).analyze();
    const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(bad.map((v) => `${where}: ${v.id} ${v.nodes[0]?.html}`)).toEqual([]);
  };
  const extra = await page.request.post('/api/actions', {
    headers: { 'x-workspace-id': workspaceId },
    data: {
      kind: 'plan_items',
      payload: {
        year,
        items: [
          {
            title: 'Livro de engenharia',
            area: 'Aprendizado',
            startDate: `${year}-01-05`,
            endDate: `${year}-03-31`,
            budgetCents: 25_000,
          },
          {
            title: 'Amortização de fim de ano',
            area: 'Finanças',
            kind: 'financial',
            endDate: `${year}-12-20`,
            budgetCents: 9_000_000,
          },
        ],
      },
    },
  });
  expect(extra.ok(), await extra.text()).toBeTruthy();
  await expect(page.getByTestId('plan-insights')).toContainText('O plano não cabe em dezembro');
  await page.waitForTimeout(500);
  await axe('quadro');
  await page.screenshot({ path: `${SHOTS}plano-quadro.png`, fullPage: true });
  await page.getByRole('button', { name: 'Ano', exact: true }).click();
  await expect(page.getByRole('region', { name: `Linha do ano de ${year}` })).toContainText(
    'Praia em família',
  );
  await axe('ano');
  await page.screenshot({ path: `${SHOTS}plano-ano.png`, fullPage: true });
  await page.setViewportSize({ width: 360, height: 800 });
  await expectNoHorizontalScroll(page, 'plano ano@360');
  await page.getByRole('button', { name: 'Quadro', exact: true }).click();
  await expectNoHorizontalScroll(page, 'plano quadro@360');
  await page.screenshot({ path: `${SHOTS}plano-360.png` });
});
