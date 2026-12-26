/**
 * Hungarian algorithm (shortest augmenting path form), O(rows² × columns).
 * Input: cost[row][column] with rows <= columns.
 * Output: the column given to each row, minimising the total cost.
 *
 * Rows join one at a time. If a new row wants a taken column, we follow the cheapest
 * chain of swaps that frees one up. `rowPrice` and `columnPrice` record how contested
 * each side is, which is what makes "cheapest chain" quick to find.
 */
export function minCostAssignment(cost: number[][]): number[] {
  const rows = cost.length;
  const columns = cost[0]?.length ?? 0;
  if (rows > columns) throw new Error('minCostAssignment needs rows <= columns');

  // Index 0 is a sentinel; real rows and columns count from 1.
  const rowPrice = new Array<number>(rows + 1).fill(0);
  const columnPrice = new Array<number>(columns + 1).fill(0);
  const rowOf = new Array<number>(columns + 1).fill(0);
  const cameFrom = new Array<number>(columns + 1).fill(0);

  for (let row = 1; row <= rows; row++) {
    const slack = new Array<number>(columns + 1).fill(Infinity);
    const visited = new Array<boolean>(columns + 1).fill(false);
    rowOf[0] = row;
    let column = 0;
    do {
      visited[column] = true;
      const current = rowOf[column]!;
      let step = Infinity;
      let next = 0;
      for (let c = 1; c <= columns; c++) {
        if (visited[c]) continue;
        const reduced = cost[current - 1]![c - 1]! - rowPrice[current]! - columnPrice[c]!;
        if (reduced < slack[c]!) {
          slack[c] = reduced;
          cameFrom[c] = column;
        }
        if (slack[c]! < step) {
          step = slack[c]!;
          next = c;
        }
      }
      for (let c = 0; c <= columns; c++) {
        if (visited[c]) {
          rowPrice[rowOf[c]!]! += step;
          columnPrice[c]! -= step;
        } else {
          slack[c]! -= step;
        }
      }
      column = next;
    } while (rowOf[column] !== 0);

    // Walk the chain back, shifting each row to its new column.
    while (column !== 0) {
      const previous = cameFrom[column]!;
      rowOf[column] = rowOf[previous]!;
      column = previous;
    }
  }

  const result = new Array<number>(rows).fill(-1);
  for (let c = 1; c <= columns; c++) if (rowOf[c]! > 0) result[rowOf[c]! - 1] = c - 1;
  return result;
}
