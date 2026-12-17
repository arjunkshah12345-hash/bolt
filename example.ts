type i32 = number;

export function gcd(left: i32, right: i32): i32 {
    while (right != 0) {
        const remainder = left % right;
        left = right;
        right = remainder;
    }
    return left;
}

export function fibonacci(index: i32): i32 {
    if (index < 2) { return index; }
    return fibonacci(index - 1) + fibonacci(index - 2);
}
