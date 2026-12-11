#ifndef TIMER_H
#define TIMER_H

#include <Arduino.h> // Provides F_CPU and AVR register definitions

/*
 * Periodic Timer1 tick. The class only programs the timer; whoever starts it defines
 * ISR(TIMER1_COMPA_vect) itself. A callback pointer would force that interrupt to save every
 * call-clobbered register on each tick, which costs flash and, worse, time the audio sampler needs.
 */
class Timer
{
public:
    /**
     * Configure Timer1 to trigger an interrupt every period_us microseconds
     * (but do not start it). Chooses an appropriate prescaler and OCR1A
     * value for the desired period.
     */
    void initialize(unsigned int period_us);

    /**
     * Start Timer1 with the configured period, enabling the compare match interrupt
     * (TIMER1_COMPA_vect), which the caller has to provide.
     */
    void start();

    /**
     * Stop Timer1 by disabling its interrupt and stopping the timer clock.
     */
    void stop();

private:
    // Prescaler bit settings for Timer1 (determined in initialize())
    static uint8_t clockSelectBits;
};

#endif
