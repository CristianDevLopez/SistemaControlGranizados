import type { State } from './types.ts';

export interface LogisticsRules {
  commissionPerBag: number;
  freightPerBox: number;
  bagsPerBox: number;
  otherFreight: number;
}
export const defaultLogistics: LogisticsRules = {
  commissionPerBag: 5000,
  freightPerBox: 20000,
  bagsPerBox: 4,
  otherFreight: 150000,
};
export function logisticsRules(state: State): LogisticsRules {
  return { ...defaultLogistics, ...state.settings[0].purchase?.logistics };
}
export function orderLogistics(rules: LogisticsRules, bags: number, hasOtherGoods: boolean) {
  const boxes = Math.ceil(bags / rules.bagsPerBox);
  const commission = bags * rules.commissionPerBag,
    freight = boxes * rules.freightPerBox;
  const otherFreight = hasOtherGoods ? rules.otherFreight : 0;
  return { boxes, commission, freight, otherFreight, total: commission + freight + otherFreight };
}
