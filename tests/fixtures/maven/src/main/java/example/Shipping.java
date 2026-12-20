package example;

public final class Shipping {
    private Shipping() {}

    public static boolean isFree(int amount) {
        return amount >= 500;
    }
}
