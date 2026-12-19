export interface UnitOption {
  value: string;
  label: string;
  labelMm: string;
}

export interface UnitGroup {
  id: string;
  label: string;
  labelMm: string;
  options: UnitOption[];
}

export const PRODUCT_UNIT_GROUPS: UnitGroup[] = [
  {
    id: 'count',
    label: 'Count & Pieces',
    labelMm: 'အရေအတွက် / တစ်ခုချင်း',
    options: [
      { value: 'pcs', label: 'Piece', labelMm: 'ခု / ချပ်' },
      { value: 'unit', label: 'Unit', labelMm: 'ယူနစ် / လုံး' },
      { value: 'item', label: 'Item', labelMm: 'မျိုး' },
      { value: 'pair', label: 'Pair', labelMm: 'စုံ / ရံ' },
      { value: 'set', label: 'Set', labelMm: 'အစုံ' },
      { value: 'dozen', label: 'Dozen (12)', labelMm: 'ဒါဇင် (၁၂)' },
      { value: 'half-dozen', label: 'Half Dozen (6)', labelMm: 'ဒါဇင်ဝက် (၆)' },
      { value: 'gross', label: 'Gross (144)', labelMm: 'ဂရော့စ် (၁၄၄)' },
      { value: 'sheet', label: 'Sheet', labelMm: 'ချပ် / ရွက်' },
      { value: 'card', label: 'Card / Blister', labelMm: 'ကဒ်' },
      { value: 'strip', label: 'Strip', labelMm: 'အချပ် / ကဒ်' },
      { value: 'tablet', label: 'Tablet / Pill', labelMm: 'ဆေးပြား' },
      { value: 'capsule', label: 'Capsule', labelMm: 'ဆေးတောင့်' },
      { value: 'stick', label: 'Stick', labelMm: 'ချောင်း' },
      { value: 'bar', label: 'Bar', labelMm: 'တုံး / ချောင်း' },
      { value: 'book', label: 'Book / Pad', labelMm: 'အုပ်' },
      { value: 'ream', label: 'Ream', labelMm: 'ထုပ် (စက္ကူ)' },
      { value: 'loaf', label: 'Loaf', labelMm: 'လုံး (ပေါင်မုန့်)' },
      { value: 'slice', label: 'Slice', labelMm: 'ချပ် / စိတ်' },
    ],
  },
  {
    id: 'packaging',
    label: 'Packaging & Bulk',
    labelMm: 'ထုပ်ပိုးမှု / လက်ကား',
    options: [
      { value: 'pack', label: 'Pack', labelMm: 'ထုပ်' },
      { value: 'sachet', label: 'Sachet', labelMm: 'ထုပ်သေး' },
      { value: 'pouch', label: 'Pouch', labelMm: 'အိတ်သေး' },
      { value: 'box', label: 'Box', labelMm: 'ဗူး / သေတ္တာ' },
      { value: 'carton', label: 'Carton', labelMm: 'ဖာ / ကတ်ထူပုံး' },
      { value: 'case', label: 'Case', labelMm: 'ကေ့စ် / ဖာ' },
      { value: 'tray', label: 'Tray', labelMm: 'ဗန်း / ကတ်' },
      { value: 'crate', label: 'Crate', labelMm: 'ခြင်း / သေတ္တာ' },
      { value: 'bundle', label: 'Bundle', labelMm: 'စည်း / ထုံး' },
      { value: 'bunch', label: 'Bunch', labelMm: 'ခိုင် / စည်း' },
      { value: 'bag', label: 'Bag', labelMm: 'အိတ်' },
      { value: 'sack', label: 'Sack', labelMm: 'အိတ်ကြီး / ဆာလာအိတ်' },
      { value: 'bale', label: 'Bale', labelMm: 'ထုပ်ကြီး' },
      { value: 'sleeve', label: 'Sleeve', labelMm: 'ချောင်းထုပ်' },
      { value: 'kit', label: 'Kit', labelMm: 'အစုံဘူး' },
      { value: 'pallet', label: 'Pallet', labelMm: 'ပဲလက်' },
      { value: 'lot', label: 'Lot', labelMm: 'အပုံ / လော့' },
    ],
  },
  {
    id: 'weight',
    label: 'Weight & Mass',
    labelMm: 'အလေးချိန်',
    options: [
      { value: 'mg', label: 'Milligram', labelMm: 'မီလီဂရမ်' },
      { value: 'g', label: 'Gram', labelMm: 'ဂရမ်' },
      { value: 'kg', label: 'Kilogram', labelMm: 'ကီလိုဂရမ်' },
      { value: 'ton', label: 'Metric Ton', labelMm: 'တန်' },
      { value: 'lb', label: 'Pound', labelMm: 'ပေါင်' },
      { value: 'oz', label: 'Ounce', labelMm: 'အောင်စ' },
      { value: 'viss', label: 'Viss', labelMm: 'ပိဿာ' },
      { value: 'tical', label: 'Tical (Kyattha)', labelMm: 'ကျပ်သား' },
    ],
  },
  {
    id: 'volume',
    label: 'Volume, Liquids & Containers',
    labelMm: 'အရည် / ပမာဏ / ပုလင်းဗူး',
    options: [
      { value: 'ml', label: 'Milliliter', labelMm: 'မီလီလီတာ' },
      { value: 'cl', label: 'Centiliter', labelMm: 'စင်တီလီတာ' },
      { value: 'L', label: 'Liter', labelMm: 'လီတာ' },
      { value: 'gal', label: 'Gallon', labelMm: 'ဂါလန်' },
      { value: 'fl oz', label: 'Fluid Ounce', labelMm: 'အောင်စ (အရည်)' },
      { value: 'bottle', label: 'Bottle', labelMm: 'ပုလင်း' },
      { value: 'can', label: 'Can / Tin', labelMm: 'သံဗူး' },
      { value: 'jar', label: 'Jar', labelMm: 'ဖန်ပုလင်း / အိုး' },
      { value: 'jug', label: 'Jug', labelMm: 'ခရား / ပုံး' },
      { value: 'tube', label: 'Tube', labelMm: 'ညှစ်ဗူး / ကျူ့' },
      { value: 'vial', label: 'Vial / Ampoule', labelMm: 'ဆေးပုလင်းငယ်' },
      { value: 'drum', label: 'Drum', labelMm: 'ပီပါ / ဒရမ်' },
      { value: 'barrel', label: 'Barrel', labelMm: 'စည်' },
      { value: 'bucket', label: 'Bucket', labelMm: 'ပုံး' },
      { value: 'cup', label: 'Cup', labelMm: 'ခွက်' },
      { value: 'bowl', label: 'Bowl', labelMm: 'ပန်းကန်လုံး' },
      { value: 'plate', label: 'Plate / Serving', labelMm: 'ပွဲ / ပန်းကန်' },
    ],
  },
  {
    id: 'dimension',
    label: 'Length, Area & Hardware',
    labelMm: 'အလျား / ဧရိယာ / ဆောက်လုပ်ရေး',
    options: [
      { value: 'mm', label: 'Millimeter', labelMm: 'မီလီမီတာ' },
      { value: 'cm', label: 'Centimeter', labelMm: 'စင်တီမီတာ' },
      { value: 'm', label: 'Meter', labelMm: 'မီတာ' },
      { value: 'in', label: 'Inch', labelMm: 'လက်မ' },
      { value: 'ft', label: 'Foot', labelMm: 'ပေ' },
      { value: 'yd', label: 'Yard', labelMm: 'ကိုက်' },
      { value: 'sqft', label: 'Square Foot', labelMm: 'စတုရန်းပေ' },
      { value: 'sqm', label: 'Square Meter', labelMm: 'စတုရန်းမီတာ' },
      { value: 'cuft', label: 'Cubic Foot', labelMm: 'ကုဗပေ' },
      { value: 'roll', label: 'Roll', labelMm: 'လိပ်' },
      { value: 'coil', label: 'Coil', labelMm: 'ခွေ' },
      { value: 'spool', label: 'Spool', labelMm: 'ရစ် / လုံး' },
    ],
  },
  {
    id: 'grain',
    label: 'Traditional Grain & Dry Goods',
    labelMm: 'ဆန် / ပဲ / ရိုးရာခြင်တွယ်မှု',
    options: [
      { value: 'pyi', label: 'Pyi', labelMm: 'ပြည်' },
      { value: 'tin', label: 'Tin (Basket)', labelMm: 'တင်း' },
      { value: 'basket', label: 'Basket', labelMm: 'တောင်း' },
      { value: 'nozan', label: 'Condensed Milk Can', labelMm: 'နို့ဆီဗူး' },
    ],
  },
];

export const ALL_PRODUCT_UNIT_VALUES: string[] = PRODUCT_UNIT_GROUPS.flatMap((g) =>
  g.options.map((o) => o.value),
);

export function isPresetUnit(unit: string): boolean {
  return ALL_PRODUCT_UNIT_VALUES.includes(unit);
}
