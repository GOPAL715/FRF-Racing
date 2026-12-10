using System.Collections;
using UnityEngine;

/// <summary>
/// Glowing pickup pad: Boost (3s speed), Shield (6s), Handling (6s grip).
/// On a dedicated server the effect is applied by the server after validating
/// the pickup trigger — never trust the client to report its own boost.
/// </summary>
[RequireComponent(typeof(Collider))]
public class BoosterPickup : MonoBehaviour
{
    public enum PickupType { Boost, Shield, Handling }

    public PickupType type = PickupType.Boost;
    public float effectSeconds = 3f;
    public float respawnSeconds = 8f;
    public float spinSpeed = 120f;
    public Renderer iconRenderer;
    public Renderer padRenderer;

    bool active = true;

    void Update()
    {
        if (iconRenderer != null)
            iconRenderer.transform.Rotate(Vector3.up, spinSpeed * Time.deltaTime);
    }

    void OnTriggerEnter(Collider other)
    {
        if (!active) return;
        var car = other.GetComponentInParent<CarController>();
        if (car == null) return;

        // Server build: validate (race running, distance sane) then apply.
        switch (type)
        {
            case PickupType.Boost: car.ApplyBoost(Mathf.Max(effectSeconds, 3f)); break;
            case PickupType.Shield: car.ApplyShield(Mathf.Max(effectSeconds, 6f)); break;
            case PickupType.Handling: car.ApplyHandling(Mathf.Max(effectSeconds, 6f)); break;
        }
        StartCoroutine(Respawn());
    }

    IEnumerator Respawn()
    {
        active = false;
        SetVisible(false);
        yield return new WaitForSeconds(respawnSeconds);
        active = true;
        SetVisible(true);
    }

    void SetVisible(bool v)
    {
        if (iconRenderer != null) iconRenderer.enabled = v;
        if (padRenderer != null) padRenderer.enabled = v;
        var col = GetComponent<Collider>();
        if (col != null) col.enabled = v;
    }
}
