package example;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertFalse;

class ShippingTest {
    @Test
    void shippingIsNotFreeBelowTheThreshold() {
        assertFalse(Shipping.isFree(499));
    }
}
