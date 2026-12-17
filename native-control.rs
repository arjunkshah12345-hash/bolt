use std::hint::black_box;
use std::time::Instant;

fn mix(mut value: u32, count: u32) -> u32 {
    for _ in 0..count {
        value = value.rotate_left(4);
        value = value.wrapping_add(262148) ^ (value >> 11);
    }
    value
}

fn sum(mut count: i32) -> u32 {
    let mut result = 0u32;
    while count > 0 {
        result = result.wrapping_add(count as u32);
        count -= 1;
    }
    result
}

fn branches(mut count: u32) -> u32 {
    let mut state = 17u32;
    while count > 0 {
        state = if state & 1 != 0 {
            state.wrapping_mul(3).wrapping_add(count)
        } else {
            (state >> 1) ^ count
        };
        count -= 1;
    }
    state
}

fn step(value: u32) -> u32 {
    value.wrapping_mul(31).wrapping_add(value >> 7)
}

fn calls(mut count: u32) -> u32 {
    let mut state = 11;
    while count > 0 {
        state = count ^ step(state);
        count -= 1;
    }
    state
}

fn fibonacci(index: u32) -> u32 {
    if index < 2 {
        return index;
    }
    fibonacci(index - 1).wrapping_add(fibonacci(index - 2))
}

fn measure(run: impl Fn() -> u32) {
    let expected = black_box(run());
    let mut samples = [0u128; 31];
    let mut batch = 1;
    let mut index = 0;
    while index < samples.len() {
        let start = Instant::now();
        for _ in 0..batch {
            assert_eq!(black_box(run()), expected);
        }
        let elapsed = start.elapsed().as_nanos();
        if elapsed < 100_000 && batch < 65536 {
            batch *= 2;
            index = 0;
        } else {
            samples[index] = elapsed;
            index += 1;
        }
    }
    samples.sort_unstable();
    println!(
        "{{\"result\":{},\"batch\":{},\"median_ns\":{:.3}}}",
        expected as i32,
        batch,
        samples[15] as f64 / batch as f64
    );
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let first = args[2].parse::<i32>().unwrap() as u32;
    match args[1].as_str() {
        "mix" => {
            let count = args[3].parse::<u32>().unwrap();
            measure(|| mix(black_box(first), black_box(count)));
        }
        "sum" => measure(|| sum(black_box(first as i32))),
        "branches" => measure(|| branches(black_box(first))),
        "calls" => measure(|| calls(black_box(first))),
        "fibonacci" => measure(|| fibonacci(black_box(first))),
        _ => panic!("unknown workload"),
    }
}
