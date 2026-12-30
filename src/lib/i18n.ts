import type { LanguageCode } from '../types/erp';

type TranslationKey =
  | 'nav.overview'
  | 'nav.pos'
  | 'nav.sales'
  | 'nav.products'
  | 'nav.inventory'
  | 'nav.stockTransfers'
  | 'nav.barcodes'
  | 'nav.pricing'
  | 'nav.purchases'
  | 'nav.expenses'
  | 'nav.shifts'
  | 'nav.customers'
  | 'nav.suppliers'
  | 'nav.reports'
  | 'nav.approvals'
  | 'nav.importBackup'
  | 'nav.users'
  | 'nav.saasAdmin'
  | 'nav.audit'
  | 'nav.settings'
  | 'group.sales'
  | 'group.catalog'
  | 'group.finance'
  | 'group.directory'
  | 'group.insights'
  | 'group.system'
  | 'common.search'
  | 'common.save'
  | 'common.cancel'
  | 'common.delete'
  | 'common.edit'
  | 'common.add'
  | 'common.exportCsv'
  | 'common.print'
  | 'common.close'
  | 'common.loading'
  | 'common.all'
  | 'common.actions'
  | 'common.signOut'
  | 'pos.title'
  | 'pos.cart'
  | 'pos.emptyCart'
  | 'pos.subtotal'
  | 'pos.discount'
  | 'pos.tax'
  | 'pos.total'
  | 'pos.checkout'
  | 'pos.clearCart'
  | 'pos.retail'
  | 'pos.wholesale'
  | 'pos.walkIn'
  | 'pos.cashReceived'
  | 'pos.change'
  | 'pos.paymentMethod'
  | 'pos.paymentRef'
  | 'dash.todaySales'
  | 'dash.monthSales'
  | 'dash.grossProfit'
  | 'dash.lowStock'
  | 'dash.recentSales'
  | 'dash.salesTrend'
  | 'dash.topProducts'
  | 'dash.loadSample';

const dict: Record<LanguageCode, Record<TranslationKey, string>> = {
  en: {
    'nav.overview': 'Overview',
    'nav.pos': 'POS Terminal',
    'nav.sales': 'Sales & Refunds',
    'nav.products': 'Products',
    'nav.inventory': 'Inventory & FIFO',
    'nav.stockTransfers': 'Stock Transfers',
    'nav.barcodes': 'Barcode Labels',
    'nav.pricing': 'Pricing Engine',
    'nav.purchases': 'Purchases',
    'nav.expenses': 'Expenses',
    'nav.shifts': 'Cash Shifts',
    'nav.customers': 'Customers',
    'nav.suppliers': 'Suppliers',
    'nav.reports': 'Reports',
    'nav.approvals': 'Approvals',
    'nav.importBackup': 'Import & Backup',
    'nav.users': 'Users & Access',
    'nav.saasAdmin': 'Rental Tenants',
    'nav.audit': 'Audit Log',
    'nav.settings': 'Settings',
    'group.sales': 'Sales',
    'group.catalog': 'Catalog',
    'group.finance': 'Finance',
    'group.directory': 'Directory',
    'group.insights': 'Insights',
    'group.system': 'System',
    'common.search': 'Search...',
    'common.save': 'Save',
    'common.cancel': 'Cancel',
    'common.delete': 'Delete',
    'common.edit': 'Edit',
    'common.add': 'Add',
    'common.exportCsv': 'Export CSV',
    'common.print': 'Print Receipt',
    'common.close': 'Close',
    'common.loading': 'Loading...',
    'common.all': 'All',
    'common.actions': 'Actions',
    'common.signOut': 'Sign Out',
    'pos.title': 'Point of Sale',
    'pos.cart': 'Current Order',
    'pos.emptyCart': 'Select products to start a sale',
    'pos.subtotal': 'Subtotal',
    'pos.discount': 'Discount',
    'pos.tax': 'Tax',
    'pos.total': 'Total',
    'pos.checkout': 'Complete Sale',
    'pos.clearCart': 'Clear',
    'pos.retail': 'Retail',
    'pos.wholesale': 'Wholesale',
    'pos.walkIn': 'Walk-in Customer',
    'pos.cashReceived': 'Cash Received',
    'pos.change': 'Change Due',
    'pos.paymentMethod': 'Payment Method',
    'pos.paymentRef': 'Transaction Ref',
    'dash.todaySales': "Today's Revenue",
    'dash.monthSales': 'Total Revenue',
    'dash.grossProfit': 'Gross Profit (FIFO)',
    'dash.lowStock': 'Low Stock Items',
    'dash.recentSales': 'Recent Invoices',
    'dash.salesTrend': 'Sales vs FIFO Cost',
    'dash.topProducts': 'Top Selling Products',
    'dash.loadSample': 'Load Sample Store Data',
  },
  my: {
    'nav.overview': 'ခြုံငုံသုံးသပ်ချက်',
    'nav.pos': 'အရောင်းကောင်တာ (POS)',
    'nav.sales': 'အရောင်းနှင့် ပြန်အမ်း',
    'nav.products': 'ကုန်ပစ္စည်းများ',
    'nav.inventory': 'ကုန်လှောင်ရုံနှင့် FIFO',
    'nav.stockTransfers': 'ကုန်လွှဲပြောင်းမှုများ',
    'nav.barcodes': 'Barcode ထုတ်ရန်',
    'nav.pricing': 'ဈေးနှုန်းစနစ် (Pricing)',
    'nav.purchases': 'အဝယ်စာရင်း',
    'nav.expenses': 'ကုန်ကျစရိတ်များ',
    'nav.shifts': 'ငွေသားအဆိုင်း (Shifts)',
    'nav.customers': 'ဖောက်သည်များ',
    'nav.suppliers': 'ပေးသွင်းသူများ',
    'nav.reports': 'အစီရင်ခံစာများ',
    'nav.approvals': 'အတည်ပြုချက်များ',
    'nav.importBackup': 'Import & Backup',
    'nav.users': 'အသုံးပြုသူ ထိန်းချုပ်မှု',
    'nav.saasAdmin': 'အငှားလိုင်စင် စီမံခန့်ခွဲမှု',
    'nav.audit': 'လုပ်ဆောင်မှုမှတ်တမ်း',
    'nav.settings': 'ဆက်တင်များ',
    'group.sales': 'အရောင်းပိုင်း',
    'group.catalog': 'ကုန်ပစ္စည်းပိုင်း',
    'group.finance': 'ဘဏ္ဍာရေး',
    'group.directory': 'လိပ်စာစာရင်း',
    'group.insights': 'သုံးသပ်ချက်',
    'group.system': 'စနစ်',
    'common.search': 'ရှာဖွေရန်...',
    'common.save': 'သိမ်းမည်',
    'common.cancel': 'ပယ်ဖျက်',
    'common.delete': 'ဖျက်မည်',
    'common.edit': 'ပြင်ဆင်မည်',
    'common.add': 'အသစ်ထည့်မည်',
    'common.exportCsv': 'CSV ထုတ်မည်',
    'common.print': 'ဘောက်ချာထုတ်မည်',
    'common.close': 'ပိတ်မည်',
    'common.loading': 'ဆွဲယူနေသည်...',
    'common.all': 'အားလုံး',
    'common.actions': 'လုပ်ဆောင်ချက်',
    'common.signOut': 'ထွက်မည်',
    'pos.title': 'အရောင်းကောင်တာ',
    'pos.cart': 'မှာယူထားသော စာရင်း',
    'pos.emptyCart': 'ရောင်းချရန် ပစ္စည်းရွေးချယ်ပါ',
    'pos.subtotal': 'စုစုပေါင်းတန်ဖိုး',
    'pos.discount': 'လျှော့ဈေး',
    'pos.tax': 'အခွန်',
    'pos.total': 'ကျသင့်ငွေ',
    'pos.checkout': 'အရောင်းအတည်ပြုမည်',
    'pos.clearCart': 'ရှင်းမည်',
    'pos.retail': 'လက်လီ',
    'pos.wholesale': 'လက်ကား',
    'pos.walkIn': 'လမ်းကြုံဖောက်သည်',
    'pos.cashReceived': 'လက်ခံငွေ',
    'pos.change': 'ပြန်အမ်းငွေ',
    'pos.paymentMethod': 'ငွေပေးချေမှု',
    'pos.paymentRef': 'လွှဲငွေအမှတ်စဉ်',
    'dash.todaySales': 'ယနေ့အရောင်း',
    'dash.monthSales': 'စုစုပေါင်းအရောင်း',
    'dash.grossProfit': 'အမြတ်ငွေ (FIFO)',
    'dash.lowStock': 'လက်ကျန်နည်းပစ္စည်း',
    'dash.recentSales': 'နောက်ဆုံးဘောက်ချာများ',
    'dash.salesTrend': 'အရောင်းနှင့် FIFO အရင်း',
    'dash.topProducts': 'အရောင်းရဆုံး ပစ္စည်းများ',
    'dash.loadSample': 'နမူနာဒေတာ ထည့်သွင်းမည်',
  },
};

export function t(lang: LanguageCode, key: TranslationKey): string {
  return dict[lang]?.[key] ?? dict.en[key] ?? key;
}
