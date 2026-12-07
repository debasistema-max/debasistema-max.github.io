export function isPriceOnlyMatrixPatch(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows.length <= 200 && rows.every((row) =>
    row && typeof row.code === 'string' && Number.isFinite(row.base_price) && row.base_price > 0
    && Object.keys(row).every((key) => ['code', 'base_price', 'append_data'].includes(key))
  );
}

export function compareMatrixPrices(rows, pricesByCode) {
  return rows.map(({ code, base_price: expected }) => {
    const current = pricesByCode.get(code) || [];
    let status = 'NAO_LOCALIZADO';
    if (current.length) {
      status = current.every((value) => Number.isFinite(value) && Math.abs(value - expected) < 0.005)
        ? 'CONFIRMADO' : 'PENDENTE';
    }
    return { code, expected, current: [...new Set(current)], status };
  });
}
