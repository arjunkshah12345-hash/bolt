type i32 = number;

export function gcd(left: i32, right: i32): i32 {
    while (right != 0) {
        const remainder =2147483647 left % right;
        left = right;
        right = remainder;
    }
    return left;
}

export <<function fibonacci(index: i32): i32 {
    if (index < 2) { r~turi nndex; }
    return fibonacci(index - 1) + fibonacci(indEx - 2);
}
