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
  // o ano inicial depende da data de hoje; espera carregar antes de decidir se avança
  const template = page.getByRole('button', { name: 'Usar o modelo com seis áreas' });
  await expect(template).toBeVisible();
  if (!(await page.getByText(String(year), { exact: true }).isVisible()))
    await page.getByRole('button', { name: 'Próximo ano' }).click();
  await expect(page.getByText(String(year), { exact: true })).toBeVisible();
  await template.click();
  await expect(page.getByTestId('plan-item')).toHaveCount(20);

  await page.getByRole('button', { name: 'Nova iniciativa em Viagem' }).click();
  await page.getByLabel('Nome', { exact: true }).fill('Praia em família');
  await page.getByLabel('Prazo ou data').fill(`${year}-09-10`);
  await page.getByLabel('Custo previsto (R$)').fill('6.000');
  await page.getByRole('button', { name: 'Salvar' }).click();
  const card = page.getByTestId('plan-item').filter({ hasText: 'Praia em família' });
  await expect(card).toContainText('6.000,00');

  // custo dividido por mês: meses, início e fim se completam
  await page.getByRole('button', { name: 'Nova iniciativa em Aprendizado' }).click();
  await page.getByLabel('Nome', { exact: true }).fill('Pós-graduação');
  await page.getByLabel('Início', { exact: true }).fill(`${year}-02-01`);
  await page.getByLabel('Prazo ou data').fill(`${year}-11-30`);
  await page.getByLabel('Custo previsto (R$)').fill('6.000');
  await page.getByLabel('Dividir o custo por mês').click();
  await expect(page.getByLabel('Número de meses')).toHaveValue('10');
  await expect(page.getByLabel('Último mês')).toHaveValue(`${year}-11-01`);
  await page.getByLabel('Número de meses').fill('6');
  await expect(page.getByLabel('Último mês')).toHaveValue(`${year}-07-01`);
  await page.getByLabel('Último mês').selectOption(`${year}-05-01`);
  await expect(page.getByLabel('Número de meses')).toHaveValue('4');
  await expect(page.getByRole('dialog')).toContainText(`4x de R$ 1.500,00, de fev/${year} a mai/${year}`);
  await page.screenshot({ path: `${SHOTS}plano-dividir.png` });
  // girar a tela com o formulário aberto não perde o que foi digitado
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByLabel('Nome', { exact: true })).toHaveValue('Pós-graduação');
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SHOTS}plano-dividir-390.png` });
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.getByRole('button', { name: 'Salvar' }).click();
  await expect(page.getByTestId('plan-item').filter({ hasText: 'Pós-graduação' })).toContainText('4x de');

  await page.getByRole('button', { name: 'Ações de Academia' }).click();
  await page.getByRole('menuitem', { name: 'Registrar progresso' }).click();
  await page.getByRole('button', { name: 'Registrar', exact: true }).click();
  await expect(page.getByTestId('plan-item').filter({ hasText: 'Academia' })).toContainText('1 de 3');
  await expect(page.locator('[role=dialog]')).toHaveCount(0);

  const axe = async (where: string, root = 'main') => {
    const r = await new AxeBuilder({ page }).include(root).withTags(['wcag2a', 'wcag2aa']).analyze();
    const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(bad.map((v) => `${where}: ${v.id} ${v.nodes[0]?.html}`)).toEqual([]);
  };
  // subtarefas: cria duas, marca, edita, apaga e confere o cartão
  await page.getByRole('button', { name: 'Ações de Praia em família' }).click();
  await page.getByRole('menuitem', { name: 'Subtarefas' }).click();
  const box = page.getByRole('dialog');
  for (const [name, due] of [
    ['Reservar pousada', `${year}-03-10`],
    ['Revisar o carro', ''],
    ['Comprar protetor', ''],
  ] as const) {
    await box.getByLabel('Nova subtarefa', { exact: true }).fill(name);
    if (due) await box.getByLabel('Prazo da nova subtarefa (opcional)').fill(due);
    await box.getByLabel('Nova subtarefa', { exact: true }).press('Enter');
    await expect(box.getByRole('checkbox', { name })).toBeVisible();
    await expect(box.getByLabel('Nova subtarefa', { exact: true })).toHaveValue('');
  }
  await box.getByRole('checkbox', { name: 'Reservar pousada' }).click();
  await expect(box.getByTestId('plan-subtasks').locator('..')).toContainText('1 de 3');
  await box.getByRole('button', { name: 'Editar a subtarefa Revisar o carro' }).click();
  await box.getByLabel('Nome da subtarefa').fill('Revisão do carro');
  await box.getByRole('button', { name: 'Salvar' }).click();
  await expect(box.getByRole('checkbox', { name: 'Revisão do carro' })).toBeVisible();
  await page.waitForTimeout(300);
  await axe('subtarefas', '[role=dialog]');
  await page.screenshot({ path: `${SHOTS}plano-subtarefas.png` });
  await page.setViewportSize({ width: 360, height: 800 });
  await box.getByLabel('Nova subtarefa', { exact: true }).fill('Ver a previsão');
  await page.waitForTimeout(600);
  await expectNoHorizontalScroll(page, 'subtarefas@360');
  await page.screenshot({ path: `${SHOTS}plano-subtarefas-360.png` });
  await page.setViewportSize({ width: 1280, height: 860 });
  await box.getByRole('button', { name: 'Apagar a subtarefa Comprar protetor' }).click();
  await page.getByRole('button', { name: 'Apagar', exact: true }).click();
  await expect(box.getByRole('checkbox')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(card).toContainText('1 de 2 subtarefas feitas');

  // histórico: abre pelo cartão, registra de dentro, volta aos detalhes e apaga
  await card.getByRole('button', { name: 'Praia em família', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Nenhum registro ainda.');
  await dialog.getByRole('button', { name: 'Registrar progresso' }).click();
  await page.getByLabel('Quanto está pronto (%)').fill('40');
  await page.getByLabel('O que avançou (opcional)').fill('Pousada reservada');
  await page.getByRole('button', { name: 'Registrar', exact: true }).click();
  const history = page.getByTestId('plan-history');
  await expect(history).toContainText('40%');
  await expect(history).toContainText('Pousada reservada');
  await expect(dialog).toContainText('40% pronto');
  await page.waitForTimeout(300);
  await axe('histórico', '[role=dialog]');
  await page.screenshot({ path: `${SHOTS}plano-historico.png` });
  await dialog.getByRole('button', { name: /^Apagar o registro de/ }).click();
  await page.getByRole('button', { name: 'Apagar', exact: true }).click();
  await expect(dialog).toContainText('Nenhum registro ainda.');
  await page.keyboard.press('Escape');
  await expect(page.locator('[role=dialog]')).toHaveCount(0);
  await expect(card).not.toContainText('40%');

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
  // girar a tela mantém o ano e a visão
  await expect(page.getByRole('region', { name: `Linha do ano de ${year}` })).toBeVisible();
  await expectNoHorizontalScroll(page, 'plano ano@360');
  await page.getByRole('button', { name: 'Quadro', exact: true }).click();
  await expectNoHorizontalScroll(page, 'plano quadro@360');
  await page.screenshot({ path: `${SHOTS}plano-360.png` });
  await page.getByRole('button', { name: 'Ações de Academia' }).click();
  await page.getByRole('menuitem', { name: 'Ver histórico' }).click();
  await expect(page.getByTestId('plan-history').getByRole('listitem')).toHaveCount(1);
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SHOTS}plano-historico-360.png` });
});
