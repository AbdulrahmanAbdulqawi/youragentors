import assert from "node:assert/strict";
import { test } from "node:test";
import { describeHabits, languageOf, measureHabits, nameCaseOf, scanLine, semicolonOf, testPatternOf, type LanguageHabits, type MeasuredFile } from "./conventions.ts";

const files = (map: Record<string, string>): MeasuredFile[] => Object.entries(map).map(([path, text]) => ({ path, text }));
const lang = (all: LanguageHabits[], language: LanguageHabits["language"]): LanguageHabits => {
  const found = all.find((h) => h.language === language);
  assert.ok(found, `${language} was measured`);
  return found;
};

/** A TypeScript file written with 2 spaces, single quotes and no semicolons. */
const tsFile = (name: string): string =>
  [
    "import { money } from './money'",
    "import type { Cart } from './cart'",
    "",
    "// it's \"free\" over 100: quotes in a comment are not counted",
    `export function ${name}(cart: Cart) {`,
    "  const total = money(cart.items)",
    "  if (total > 100) {",
    "    return 'free'",
    "  }",
    "  const label = 'paid'",
    "  return label",
    "}",
    "",
  ].join("\n");

/** A C# file written with 4 spaces. */
const csFile = (name: string): string =>
  [
    "namespace Shop.Core.Services;",
    "",
    `public class ${name}`,
    "{",
    "    private readonly IOrderRepository _orders;",
    "",
    `    public ${name}(IOrderRepository orders)`,
    "    {",
    "        _orders = orders;",
    "    }",
    "",
    "    public async Task<Result<Order>> PlaceOrderAsync(Cart cart)",
    "    {",
    "        if (cart.Items.Count == 0)",
    "        {",
    '            return Result<Order>.Fail("Empty cart");',
    "        }",
    "        return Result<Order>.Ok(new Order(cart));",
    "    }",
    "}",
    "",
  ].join("\n");

/** A Python file written with 4 spaces and double quotes. */
const pyFile = (name: string): string =>
  [
    `def ${name}(cart):`,
    '    """Docstrings are not the habit for strings."""',
    "    total = sum(item.price for item in cart.items)",
    "    if total > 100:",
    '        return "free"',
    '    label = "paid"',
    '    return label + " " + "now"',
    "",
  ].join("\n");

test("a TypeScript project: 2 spaces, single quotes, no semicolons, kebab-case names, tests beside the code", () => {
  const all = measureHabits(
    files({
      "src/order-list.ts": tsFile("orderList"),
      "src/cart-total.ts": tsFile("cartTotal"),
      "src/apply-coupon.ts": tsFile("applyCoupon"),
      "src/index.ts": tsFile("main"),
      "src/order-list.test.ts": tsFile("testOrderList"),
      "src/cart-total.test.ts": tsFile("testCartTotal"),
      "README.md": "# not code, not measured",
    }),
  );
  assert.equal(all.length, 1, "only TypeScript: the README is no language");
  const ts = lang(all, "typescript");
  assert.equal(ts.files, 6);
  assert.deepEqual(ts.indentation, { value: "2 spaces", top: "2 spaces", share: 1, counted: 36 });
  assert.equal(ts.quotes?.value, "single");
  assert.equal(ts.quotes?.share, 1, "the double quotes in the comment are not counted");
  assert.equal(ts.semicolons?.value, "no");
  assert.equal(ts.semicolons?.counted, 36, "two imports, two consts and two returns per file");
  assert.equal(ts.fileNames?.value, "kebab-case");
  assert.equal(ts.fileNames?.counted, 5, "index.ts is one word, which says nothing");
  assert.equal(ts.lineEndings?.value, "LF");
  assert.equal(ts.finalNewline?.value, "yes");
  assert.ok(ts.lineLength && ts.lineLength.p95 > 20 && ts.lineLength.p95 < 80);
  assert.equal(ts.tests?.place.value, "beside the code");
  assert.equal(ts.tests?.naming?.value, "*.test.ts");
  assert.equal(ts.tests?.files, 2);
  assert.match(describeHabits(all)[0]!, /^TypeScript \(6 files\): 2 spaces 100%, single quotes 100%, no semicolons 100%, kebab-case names 100%/);
});

test("a C# project: 4 spaces, PascalCase names, tests in a *.Tests project; quotes and semicolons are not habits there", () => {
  const all = measureHabits(
    files({
      "Shop.Core/Services/OrderService.cs": csFile("OrderService"),
      "Shop.Core/Services/CartService.cs": csFile("CartService"),
      "Shop.Core/Services/IOrderService.cs": csFile("IOrderService"),
      "Shop.Api/Program.cs": 'var app = WebApplication.CreateBuilder(args).Build();\napp.Run();\n',
      "Shop.Tests/Services/OrderServiceTests.cs": csFile("OrderServiceTests"),
      "Shop.Tests/Services/CartServiceTests.cs": csFile("CartServiceTests"),
      "Shop.Tests/Helpers/Fakes.cs": csFile("Fakes"),
    }),
  );
  const cs = lang(all, "csharp");
  assert.equal(cs.indentation?.value, "4 spaces");
  assert.equal(cs.indentation?.share, 1);
  assert.equal(cs.fileNames?.value, "PascalCase");
  assert.equal(cs.fileNames?.counted, 7, "IOrderService and Program are PascalCase too");
  assert.equal(cs.quotes, undefined);
  assert.equal(cs.semicolons, undefined);
  assert.equal(cs.tests?.place.value, "in a test folder");
  assert.equal(cs.tests?.files, 3, "a helper in the test project is a test file by where it is");
  assert.equal(cs.tests?.naming?.value, "*Tests.cs");
  assert.equal(cs.tests?.naming?.counted, 2, "only names with the pattern count for naming");
});

test("a Python project: 4 spaces, snake_case names, double quotes, tests in tests/ named test_*.py", () => {
  const py = lang(
    measureHabits(
      files({
        "shop/order_service.py": pyFile("place_order"),
        "shop/cart_total.py": pyFile("cart_total"),
        "shop/apply_coupon.py": pyFile("apply_coupon"),
        "shop/__init__.py": "",
        "tests/test_order_service.py": pyFile("test_place_order"),
        "tests/test_cart_total.py": pyFile("test_cart_total"),
      }),
    ),
    "python",
  );
  assert.equal(py.indentation?.value, "4 spaces");
  assert.equal(py.fileNames?.value, "snake_case");
  assert.equal(py.quotes?.value, "double");
  assert.equal(py.quotes?.counted, 20, "four strings a file, docstrings left out");
  assert.equal(py.tests?.place.value, "in a test folder");
  assert.equal(py.tests?.naming?.value, "test_*.py");
});

test("half tabs and half spaces is mixed: no habit, and the share says how split it is", () => {
  const tabs = tsFile("withTabs").replace(/^( +)/gm, (lead) => "\t".repeat(lead.length / 2));
  const ts = lang(
    measureHabits(
      files({
        "src/a-one.ts": tabs,
        "src/a-two.ts": tabs,
        "src/b-one.ts": tsFile("withSpaces"),
        "src/b-two.ts": tsFile("withSpaces"),
      }),
    ),
    "typescript",
  );
  assert.equal(ts.indentation?.value, "mixed");
  assert.equal(ts.indentation?.share, 0.5);
  assert.match(describeHabits([ts])[0]!, /mixed (tabs|2 spaces) \(50%\)/);
});

test("a habit needs most of the code: 80% counts, less is mixed (W-D6)", () => {
  const semi = (n: number): string => Array.from({ length: n }, (_, i) => `const a${i} = ${i};`).join("\n");
  const bare = (n: number): string => Array.from({ length: n }, (_, i) => `const b${i} = ${i}`).join("\n");
  const at = (withSemicolons: number, without: number) =>
    lang(measureHabits(files({ "a.ts": semi(withSemicolons), "b.ts": bare(without), "c.ts": "" })), "typescript").semicolons;
  assert.equal(at(8, 2)?.value, "yes");
  assert.equal(at(7, 3)?.value, "mixed");
  assert.equal(at(7, 3)?.top, "yes");
});

test("too little to tell is left out, never guessed; a language with fewer than 3 files is not measured", () => {
  const all = measureHabits(
    files({
      "a-b.ts": "const x = 'y'\n",
      "c-d.ts": "export {}\n",
      "e-f.ts": "",
      "only.py": "x = 1\n",
      "other.py": "y = 2\n",
    }),
  );
  assert.deepEqual(all.map((h) => h.language), ["typescript"]);
  const ts = all[0]!;
  assert.equal(ts.indentation, undefined);
  assert.equal(ts.quotes, undefined);
  assert.equal(ts.semicolons, undefined);
  assert.equal(ts.lineLength, undefined);
  assert.equal(ts.tests, undefined);
  assert.equal(ts.fileNames?.value, "kebab-case", "three names are enough");
  assert.equal(describeHabits([{ language: "go", files: 3 }])[0], "Go (3 files): too little to tell");
});

test("Windows line endings are seen, and do not change how lines are counted", () => {
  const crlf = (text: string): string => text.replace(/\n/g, "\r\n");
  const ts = lang(
    measureHabits(files({ "src/a-b.ts": crlf(tsFile("a")), "src/c-d.ts": crlf(tsFile("c")), "src/e-f.ts": crlf(tsFile("e")), "src/g-h.ts": crlf(tsFile("g")) })),
    "typescript",
  );
  assert.equal(ts.lineEndings?.value, "CRLF");
  assert.equal(ts.indentation?.value, "2 spaces");
  assert.equal(ts.semicolons?.value, "no", "a \\r is not read as the end of a statement");
});

test("a line's strings: closed ones are counted by quote; comments, apostrophes in text and docstrings are not", () => {
  assert.deepEqual(scanLine(`const a = "it's"`, "//"), { code: 'const a = ""', single: 0, double: 1, open: false });
  assert.deepEqual(scanLine(`x = 'a' // "b"`, "//"), { code: "x = '' ", single: 1, double: 0, open: false });
  assert.equal(scanLine("<p>Don't stop</p>", "//").open, true);
  assert.equal(scanLine("<p>Don't stop</p>", "//").single, 0);
  assert.deepEqual(scanLine('"""A docstring."""', "#"), { code: '""', single: 0, double: 0, open: false });
  assert.equal(scanLine("const t = `a ${'b'}`", "//").single, 0, "a template literal is not a habit for quotes");
  assert.equal(scanLine("const s = 'a\\'b'", "//").single, 1, "an escaped quote does not end the string");
});

test("a statement on one line ends with a semicolon or not; a line that goes on, or is no statement, says nothing", () => {
  const ends = (line: string) => semicolonOf(line, scanLine(line, "//"));
  assert.equal(ends("const a = 1;"), true);
  assert.equal(ends("const a = 1; // why"), true);
  assert.equal(ends("const a = 1"), false);
  assert.equal(ends("import x from 'y'"), false);
  assert.equal(ends("import 'polyfill';"), true);
  assert.equal(ends("return"), false);
  assert.equal(ends("const a = {"), undefined);
  assert.equal(ends("return ("), undefined);
  assert.equal(ends("const f = (a) =>"), undefined);
  assert.equal(ends("const b = c +"), undefined);
  assert.equal(ends("const s = 'it goes on"), undefined);
  assert.equal(ends("foo()"), undefined);
});

test("names, test patterns and languages", () => {
  assert.equal(nameCaseOf("src/order-list.component.ts"), "kebab-case");
  assert.equal(nameCaseOf("Shop/OrderService.cs"), "PascalCase");
  assert.equal(nameCaseOf("Shop/IOrderService.cs"), "PascalCase");
  assert.equal(nameCaseOf("lib/orderList.dart"), "camelCase");
  assert.equal(nameCaseOf("shop/cart_total.py"), "snake_case");
  assert.equal(nameCaseOf("src/index.ts"), undefined);
  assert.equal(nameCaseOf("shop/__init__.py"), undefined);
  assert.equal(nameCaseOf(".eslintrc.js"), undefined);
  assert.equal(testPatternOf("src/a.test.ts"), "*.test.ts");
  assert.equal(testPatternOf("src/a.spec.tsx"), "*.spec.tsx");
  assert.equal(testPatternOf("tests/test_a.py"), "test_*.py");
  assert.equal(testPatternOf("lib/a_test.dart"), "*_test.dart");
  assert.equal(testPatternOf("Shop.Tests/OrderServiceTests.cs"), "*Tests.cs");
  assert.equal(testPatternOf("src/Manifest.cs"), undefined);
  assert.equal(testPatternOf("src/latest.ts"), undefined);
  assert.equal(languageOf("src/a.d.ts"), undefined, "type declarations follow their generator");
  assert.equal(languageOf("Makefile"), undefined);
  assert.equal(languageOf("src/App.TSX"), "typescript");
});
