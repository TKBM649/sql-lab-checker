/* 产品诊断规则注册表。D5 落地规则 1–5，D6 落地规则 6–9；
   规则 10（报错翻译）由 prepare.js 的 diagnose 独立产出，不在此注册。 */
import { cartesian } from './cartesian.js';
import { leftDowngrade } from './leftDowngrade.js';
import { nullSwallow } from './nullSwallow.js';
import { aggMisuse } from './aggMisuse.js';
import { havingMisuse } from './havingMisuse.js';
import { likePattern } from './likePattern.js';
import { emptyResult } from './emptyResult.js';
import { countScope } from './countScope.js';
import { orderLimit } from './orderLimit.js';

export const RULES = [cartesian, leftDowngrade, nullSwallow, aggMisuse, havingMisuse, likePattern, emptyResult, countScope, orderLimit];