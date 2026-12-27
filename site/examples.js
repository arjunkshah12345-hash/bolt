// Sources the playground offers. playground-test.mjs compiles each one with the CLI too.
export const examples = [
    {
        name: 'Greatest common divisor', file: 'gcd.ts',
        call: 'gcd', args: [270, 192],
        source: `export function gcd(left: i32, right: i32): i32 {
    while (right != 0) {
        const remainder = left % right;
        left = right;
        right = remainder;
    }
    return left;
}
`,
    },
    {
        name: 'Collatz steps', file: 'collatz.ts',
        call: 'steps', args: [27],
        source: `// How many steps until n reaches 1?
export function steps(n: i32): i32 {
    let count = 0;
    while (n != 1) {
        if (n % 2 == 0) {
            n = n / 2;
        } else {
            n = 3 * n + 1;
        }
        count = count + 1;
    }
    return count;
}
`,
    },
    {
        name: 'Count primes', file: 'primes.ts',
        call: 'primes', args: [10000],
        source: `function prime(n: i32): i32 {
    if (n < 2) { return 0; }
    let d = 2;
    while (d * d <= n) {
        if (n % d == 0) { return 0; }
        d = d + 1;
    }
    return 1;
}

export function primes(limit: i32): i32 {
    let total = 0;
    let n = 2;
    while (n < limit) {
        total = total + prime(n);
        n = n + 1;
    }
    return total;
}
`,
    },
    {
        name: 'Hash finalizer', file: 'murmur.ts',
        call: 'mix', args: [42],
        source: `// MurmurHash3's 32-bit finalizer: wrapping i32 multiplies and shifts.
export function mix(x: i32): i32 {
    x = x ^ (x >>> 16);
    x = x * -2048144789;
    x = x ^ (x >>> 13);
    x = x * -1028477387;
    return x ^ (x >>> 16);
}

export function rotl(x: i32, r: i32): i32 {
    return (x << r) | (x >>> (32 - r));
}
`,
    },
    {
        name: 'Fibonacci', file: 'fibonacci.ts',
        call: 'fibonacci', args: [25],
        source: `export function fibonacci(index: i32): i32 {
    if (index < 2) { return index; }
    return fibonacci(index - 1) + fibonacci(index - 2);
}
`,
    },
];
