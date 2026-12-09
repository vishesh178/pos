function pushZeroMrpLast(items = []) {
  return [...items].sort((a, b) => {
    const aZero = !((Number(a.mrp) || 0) > 0);
    const bZero = !((Number(b.mrp) || 0) > 0);
    if (aZero !== bZero) return aZero ? 1 : -1;
    return 0;
  });
}

/**
 * Query products keeping `mrp > 0` before `mrp <= 0` across paginated and limited queries,
 * preserving the provided `orderBy` within each group.
 */
async function findProductsZeroMrpLast(prisma, { where = {}, include, select, orderBy, skip = 0, take }) {
  const queryBase = {
    ...(include ? { include } : {}),
    ...(select ? { select } : {}),
    ...(orderBy ? { orderBy } : {}),
  };

  if (take === undefined) {
    const rows = await prisma.product.findMany({ ...queryBase, where });
    return pushZeroMrpLast(rows);
  }

  const wherePositive = { AND: [where, { mrp: { gt: 0 } }] };
  const whereZero = { AND: [where, { mrp: { lte: 0 } }] };

  const countPositive = await prisma.product.count({ where: wherePositive });
  const posTake = Math.max(0, Math.min(take, countPositive - skip));
  const zeroSkip = Math.max(0, skip - countPositive);
  const zeroTake = Math.max(0, take - posTake);

  const [posRows, zeroRows] = await Promise.all([
    posTake > 0
      ? prisma.product.findMany({ ...queryBase, where: wherePositive, skip, take: posTake })
      : Promise.resolve([]),
    zeroTake > 0
      ? prisma.product.findMany({ ...queryBase, where: whereZero, skip: zeroSkip, take: zeroTake })
      : Promise.resolve([]),
  ]);

  return [...posRows, ...zeroRows];
}

module.exports = {
  pushZeroMrpLast,
  findProductsZeroMrpLast,
};
