using UnityEngine;

/// <summary>
/// Arcade car used by every racer (same model & performance; only the paint
/// material color differs). Attach to a car prefab with a Rigidbody.
/// In the dedicated-server build this component runs ONLY on the server and
/// consumes NetworkInput { throttle, steer, brake, handbrake } from clients;
/// in offline/validation builds it reads the legacy Input axes instead.
/// </summary>
[RequireComponent(typeof(Rigidbody))]
public class CarController : MonoBehaviour
{
    [Header("Tuning (keep identical for every car)")]
    public float engineForce = 22f;
    public float brakeForce = 32f;
    public float reverseMaxSpeed = 11f;
    public float topSpeed = 34f;          // m/s  (~122 km/h)
    public float boostedTopSpeed = 49f;
    public float steerAngleMax = 38f;     // deg at the wheels, scaled by speed
    public float driftSteerBonus = 1.5f;
    public float gripNormal = 7f;         // lateral velocity decay /s
    public float gripDrift = 2f;
    public float gripBoosted = 11f;
    public float runoffDrag = 1.1f;       // extra drag off-road
    public float racePenaltySecondsOnReset = 2f;

    public Rigidbody rb { get; private set; }
    public float SpeedForward { get; private set; }
    public bool IsDrifting { get; private set; }
    public bool IsAirborne { get; private set; }
    public Transform LastCheckpoint { get; set; }   // set by Checkpoint.cs
    public float PenaltySeconds { get; private set; }
    /// <summary>Continuous track progress (m) assigned by the grid placer;
    /// negative while staged behind the start line. Read by RaceManager.</summary>
    public float raceStartProgress;
    /// <summary>True only for the locally driven car on this client.</summary>
    public bool isLocalPlayer;

    float boostUntil, shieldUntil, handlingUntil;
    bool grounded;

    public bool BoostActive => Time.time < boostUntil;
    public bool ShieldActive => Time.time < shieldUntil;
    public bool HandlingActive => Time.time < handlingUntil;

    void Awake() => rb = GetComponent<Rigidbody>();

    void FixedUpdate()
    {
        float throttle = Input.GetAxis("Vertical");
        float steer = Input.GetAxis("Horizontal");
        bool handbrake = Input.GetKey(KeyCode.Space);
        Drive(throttle, steer, handbrake);
    }

    /// <summary>Server-validated driving step. Call every FixedUpdate with
    /// client input on the server, or local input offline.</summary>
    public void Drive(float throttle, float steer, bool handbrake)
    {
        Vector3 fwd = transform.forward;
        SpeedForward = Vector3.Dot(rb.linearVelocity, fwd);
        IsDrifting = handbrake && Mathf.Abs(SpeedForward) > 8f && grounded;

        if (grounded && !IsAirborne)
        {
            float force = BoostActive ? engineForce * 1.55f : engineForce;
            rb.AddForce(fwd * (throttle * force), ForceMode.Acceleration);

            if (throttle < -0.1f && SpeedForward > 1f)
                rb.AddForce(fwd * (throttle * brakeForce), ForceMode.Acceleration);

            // Steering: yaw rate falls off at speed, stronger while drifting.
            float speedFactor = Mathf.Clamp01(Mathf.Abs(SpeedForward) / 9f) * (SpeedForward < -0.5f ? -1f : 1f);
            float yawRate = (IsDrifting ? 2.9f : 1.95f) * (HandlingActive ? 1.12f : 1f);
            rb.MoveRotation(Quaternion.Euler(0f, steer * yawRate * speedFactor * Mathf.Rad2Deg * Time.fixedDeltaTime, 0f) * rb.rotation);

            // Grip: bleed lateral velocity so the car follows its nose (less while drifting).
            Vector3 f = transform.forward;
            float fSpeed = Vector3.Dot(rb.linearVelocity, f);
            Vector3 lateral = rb.linearVelocity - f * fSpeed;
            float grip = IsDrifting ? gripDrift : (HandlingActive ? gripBoosted : gripNormal);
            lateral *= Mathf.Exp(-grip * Time.fixedDeltaTime);
            rb.linearVelocity = f * fSpeed + lateral;

            float max = BoostActive ? boostedTopSpeed : topSpeed;
            if (fSpeed > max)
            {
                Vector3 n = f.normalized;
                rb.linearVelocity -= n * ((fSpeed - max) * Mathf.Min(1f, Time.fixedDeltaTime * 3f));
            }
        }

        if (Input.GetKeyDown(KeyCode.R)) ResetToCheckpoint();
    }

    public void ApplyBoost(float seconds = 3f) => boostUntil = Time.time + seconds;
    public void ApplyShield(float seconds = 6f) => shieldUntil = Time.time + seconds;
    public void ApplyHandling(float seconds = 6f) => handlingUntil = Time.time + seconds;

    /// <summary>Run-off drag — call via OnTriggerStay on the runoff volume, or
    /// from a ground check each physics step. Shield negates the slowdown.</summary>
    public void ApplyRunoffDrag()
    {
        if (ShieldActive) return;
        rb.linearVelocity *= Mathf.Exp(-runoffDrag * Time.fixedDeltaTime);
    }

    public void Launch(float verticalSpeed) { rb.linearVelocity = new Vector3(rb.linearVelocity.x, verticalSpeed, rb.linearVelocity.z); IsAirborne = true; }
    void OnCollisionEnter() => IsAirborne = false;
    void OnCollisionStay(Collision c) { if (c.contacts.Length > 0 && c.contacts[0].normal.y > 0.6f) grounded = true; }
    void OnCollisionExit() => grounded = false;

    public void ResetToCheckpoint()
    {
        if (LastCheckpoint == null) return;
        PenaltySeconds += racePenaltySecondsOnReset;
        rb.position = LastCheckpoint.position + Vector3.up * 0.6f;
        rb.rotation = Quaternion.Euler(0f, LastCheckpoint.rotation.eulerAngles.y, 0f);
        rb.linearVelocity = Vector3.zero;
        rb.angularVelocity = Vector3.zero;
        IsAirborne = false;
    }
}
